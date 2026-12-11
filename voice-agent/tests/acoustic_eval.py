"""Through the air: the laptop's speakers play a sentence, the laptop's real microphone hears it.

voice_eval.py feeds audio straight into the page, a perfect signal. Here nothing is fed in: Chrome opens the real
microphone (getUserMedia, the same call a visitor's browser makes) and the sentence comes out of the speakers into
the room. That adds what a visitor's room adds: speaker colour, echo, fan noise, the mic's own processing. It is still
a synthetic voice (Windows' built-in one), not a person.

Part 1, hearing: each sentence once, Sifra's own voice muted. Checks what Whisper heard and what Sifra did.
Part 2, Sifra talking: with Sifra's voice on (the browser's voice, through the same speakers)
  - echo: Sifra answers a long question; nobody speaks. Sifra must not stop itself because it hears its own voice.
  - interrupt: while Sifra is answering, a new question is played. Sifra must stop and take the new question.

    python tests/acoustic_eval.py         (uses the local Whisper on the GPU; opens a visible Chrome window)
    python tests/acoustic_eval.py --external   the sentences are played by another device (a phone next to the
                                               laptop): the script prints each one and waits for you to play it

First it checks that the microphone can hear the speakers at all. On 12 Dec, on this laptop (Intel Smart Sound
microphone array), it could not: with speakers at 98% the mic level during playback (peak 0.003) was the same as in
silence (0.002), even with Chrome's echo cancellation, noise suppression and gain control off. The microphone driver
removes whatever the laptop itself plays. That also means Sifra's own voice can't interrupt it on such laptops, but it
makes a speaker-to-mic loop on one machine useless for testing hearing. Then the test stops and says so.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import run_eval as E  # noqa: E402
import voice_eval as V  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

E.PORT = 8798
E.BASE = f"http://127.0.0.1:{E.PORT}"
TMP = Path(tempfile.gettempdir()) / "sifra-acoustic"
TMP.mkdir(exist_ok=True)


def play(text, wait=True):
    """Play the sentence through the default speakers (with the silence voice_eval adds around it)."""
    import base64
    path = TMP / (re.sub(r"\W+", "_", text)[:40] + ".wav")
    path.write_bytes(base64.b64decode(V.wav(text)))
    cmd = f"(New-Object Media.SoundPlayer '{path}').PlaySync()"
    p = subprocess.Popen(["powershell", "-NoProfile", "-Command", cmd])
    if wait:
        p.wait()
    return p


def words(t):
    return re.sub(r"[^a-z0-9 ]", " ", (t or "").lower()).split()


def wer(said, heard):
    """Word error rate (edit distance over words)."""
    a, b = words(said), words(heard)
    d = list(range(len(b) + 1))
    for i in range(1, len(a) + 1):
        prev, d[0] = d[0], i
        for j in range(1, len(b) + 1):
            prev, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] != b[j - 1]))
    return d[len(b)] / max(1, len(a))


def hear_through_air(s, text):
    before = s.status()["seq"]
    s.page.evaluate("window.__h = window.__sifra.listen()")       # no track given: the real microphone
    time.sleep(0.8)
    if "--external" in sys.argv:
        print(f"    >>> play now: {text!r}", flush=True)                # the listener waits up to 8 s for speech
    else:
        play(text)
    heard = s.page.evaluate("window.__h")
    if not isinstance(heard, str):
        return dict(said=text, heard=None, error=(heard or {}).get("error"), reply="")
    for _ in range(100):
        time.sleep(0.2)
        if s.status()["seq"] > before:
            break
    st = s.wait_idle()
    return dict(said=text, heard=heard, reply=st["last"], wer=round(wer(text, heard), 2))


LEVEL = """async ([ms, raw]) => {
  const c = raw ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : true;
  const st = await navigator.mediaDevices.getUserMedia({ audio: c });
  const ctx = new AudioContext(); await ctx.resume();
  const an = ctx.createAnalyser(); an.fftSize = 2048; ctx.createMediaStreamSource(st).connect(an);
  const buf = new Float32Array(an.fftSize); let peak = 0; const t0 = performance.now();
  while (performance.now() - t0 < ms) {
    an.getFloatTimeDomainData(buf); let s = 0; for (const x of buf) s += x * x;
    peak = Math.max(peak, Math.sqrt(s / buf.length)); await new Promise(r => setTimeout(r, 50));
  }
  st.getTracks().forEach(t => t.stop()); ctx.close(); return peak;
}"""


def mic_hears_speakers(b):
    pg = b.new_page(); pg.goto(E.BASE + "/agent/sifra-agent.js")
    quiet = pg.evaluate(LEVEL, [2500, True])
    pg.evaluate("window.__lv = (" + LEVEL + ")([6000, true])")
    time.sleep(0.4); play("where is your headquarters")
    loud = pg.evaluate("window.__lv"); pg.close()
    return loud > max(0.02, 4 * quiet), quiet, loud


def part1(b):
    rows = []
    cases = V.SINGLE + [("yes", "/", None), ("no", "/", None), ("skip", "/", None),
                        ("asha dot test at example dot com", "/", None), ("nine eight seven six five four three two one zero", "/", None)]
    for text, start, check in cases:
        s = E.Sess(b, start)
        r = hear_through_air(s, text)
        r["ok"] = r["heard"] is not None and (check(s, r) if check else r["wer"] <= 0.2)
        rows.append(r)
        print(f"  {'PASS' if r['ok'] else 'FAIL'} said {text!r:55} heard {r['heard']!r} (WER {r.get('wer')})")
        s.close()
    return rows


VOICE_ON = """
Object.defineProperty(navigator, 'webdriver', { get: () => false });
sessionStorage.setItem('sifra.voice', JSON.stringify({ tts: 'browser', stt: 'auto', keys: {}, remember: false }));
"""


def talking_session(b):
    ctx = b.new_context()
    ctx.add_init_script(VOICE_ON)
    page = ctx.new_page()
    page.goto(E.BASE + "/")
    page.wait_for_function("window.__sifra")
    time.sleep(9)                                                   # the greeting plays out
    return ctx, page


def part2(b):
    rows = []
    long_q = "what is the difference between the ML engineer intern and the backend engineer intern"
    # echo: Sifra speaks a long answer through the speakers; nobody talks
    ctx, page = talking_session(b)
    page.evaluate("window.__sifra.hear(%s)" % json.dumps(long_q))
    spoke, stopped_early, t0 = False, None, time.time()
    while time.time() - t0 < 25:
        sp = page.evaluate("window.__sifra.speaking()")
        spoke = spoke or sp > 0
        tr = page.evaluate("window.__sifra.traces().slice(-1)[0] || {}")
        if tr.get("barge_in"):
            stopped_early = True; break
        if spoke and not sp:
            break
        time.sleep(0.1)
    rows.append(dict(name="echo: Sifra doesn't stop itself", ok=spoke and not stopped_early,
                     note=f"spoke {spoke}, interrupted by its own echo {bool(stopped_early)}, {time.time() - t0:.1f}s"))
    ctx.close()
    # interrupt: a question played while Sifra is answering
    ctx, page = talking_session(b)
    page.evaluate("window.__sifra.hear(%s)" % json.dumps(long_q))
    for _ in range(100):
        if page.evaluate("window.__sifra.speaking()") and page.evaluate("window.__sifra.bargeWatching()"):
            break
        time.sleep(0.1)
    time.sleep(1.2)                                                 # past the echo calibration
    t_play = time.time()
    play("where is your headquarters")
    stop_at = None
    for _ in range(150):
        if not page.evaluate("window.__sifra.speaking()") and stop_at is None:
            stop_at = time.time()
        st = page.evaluate("window.__sifra.status()")
        if "bengaluru" in st["last"].lower():
            break
        time.sleep(0.1)
    last = page.evaluate("window.__sifra.status()")["last"]
    barged = any(t.get("barge_in") for t in page.evaluate("window.__sifra.traces()"))
    rows.append(dict(name="interrupt: a new question stops Sifra", ok=barged and "bengaluru" in last.lower(),
                     note=f"barge-in recorded {barged}, stopped {None if stop_at is None else round(stop_at - t_play, 1)}s after the question began, answer: {last[:70]}"))
    ctx.close()
    for r in rows:
        print(("  PASS " if r["ok"] else "  FAIL ") + r["name"], "|", r["note"])
    return rows


def main():
    env = dict(os.environ, SIFRA_RECORD_SESSIONS="1", SIFRA_SESSIONS=str(TMP / "sessions"), SIFRA_DEMO_TURNS="0",
               SIFRA_TRACES=str(TMP / "traces.jsonl"), SIFRA_SUBMISSIONS=str(TMP / "submissions.jsonl"))
    srv = subprocess.Popen([sys.executable, str(E.ROOT / "server.py"), str(E.PORT)], env=env,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    E.wait_up(E.PORT, 90)
    out = {}
    try:
        with sync_playwright() as p:
            b = p.chromium.launch(channel="chrome", headless=False,
                                  args=["--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"])
            if "--external" not in sys.argv:
                ok, quiet, loud = mic_hears_speakers(b)
                out["level_check"] = dict(silence_peak=round(quiet, 4), playing_peak=round(loud, 4), mic_hears_speakers=ok)
                print(f"mic level: silence {quiet:.4f}, while the speakers play {loud:.4f}")
                if not ok:
                    print("The microphone does not hear this machine's own speakers (the driver cancels them), so a "
                          "speaker-to-mic test can't measure hearing here. Run with --external and play the sentences "
                          "from another device.")
                    b.close()
                    (E.ROOT / "results" / "acoustic_eval.json").write_text(json.dumps(out, indent=1), encoding="utf-8")
                    return
            print("part 1: hearing through the air")
            out["hearing"] = part1(b)
            print("part 2: Sifra talking")
            out["talking"] = part2(b)
            b.close()
    finally:
        srv.terminate(); srv.wait()
    h = out["hearing"]
    print(f"hearing {sum(r['ok'] for r in h)}/{len(h)}, median WER {sorted(r.get('wer', 1) for r in h)[len(h) // 2]}; "
          f"talking {sum(r['ok'] for r in out['talking'])}/{len(out['talking'])}")
    (E.ROOT / "results" / "acoustic_eval.json").write_text(json.dumps(out, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
