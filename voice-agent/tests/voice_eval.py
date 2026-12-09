"""Voice test: real audio in, real Chrome speech recognition, real agent, real model.

Each sentence is spoken by the Windows built-in voice into a WAV file, and that audio is fed to Chrome's
speech recogniser through the agent's own listen() function (the same code the Mic button runs).
Nothing is typed. A synthetic voice in a silent file is easier than a person in a noisy room, so treat
the results as a best case. Chrome sends the audio to Google's speech service, as any web voice app does.

Usage (model server must be running):  python tests/voice_eval.py
"""
import base64
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import time
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import run_eval as E  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

E.PORT = 8769
E.BASE = "http://127.0.0.1:8769"
AUDIO = Path(__file__).parent / "audio"
AUDIO.mkdir(exist_ok=True)

FEED = """async b64 => {
  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const ctx = new AudioContext(); await ctx.resume();
  const buf = await ctx.decodeAudioData(bytes.buffer);
  const dest = ctx.createMediaStreamDestination();
  const src = ctx.createBufferSource(); src.buffer = buf; src.connect(dest);
  const result = window.__sifra.listen(dest.stream.getAudioTracks()[0]);
  setTimeout(() => src.start(), 400);
  const heard = await result;
  return { heard };
}"""


def wav(text):
    path = AUDIO / (hashlib.sha1(text.encode()).hexdigest()[:12] + ".wav")
    if not path.exists():
        script = (
            "Add-Type -AssemblyName System.Speech;"
            "$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000,"
            "[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono);"
            "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.Rate = -1;"
            "$s.SetOutputToWaveFile($env:SIFRA_WAV, $f); $s.Speak($env:SIFRA_TEXT); $s.Dispose()"
        )
        subprocess.run(["powershell", "-NoProfile", "-Command", script], check=True,
                       env=dict(os.environ, SIFRA_WAV=str(path), SIFRA_TEXT=text))
    # add silence before and after, as a live microphone would have
    src = wave.open(str(path))
    params, frames = src.getparams(), src.readframes(src.getnframes())
    src.close()
    quiet = lambda sec: b"\x00\x00" * int(params.framerate * sec)
    out = io.BytesIO()
    dst = wave.open(out, "wb")
    dst.setparams(params)
    dst.writeframes(quiet(0.5) + frames + quiet(1.5))
    dst.close()
    return base64.b64encode(out.getvalue()).decode()


def speak(s, text):
    """Play one sentence to the agent and wait until it has finished reacting."""
    before = s.status()["seq"]
    out = s.page.evaluate(FEED, wav(text))
    heard = out["heard"]
    if not isinstance(heard, str):
        return dict(said=text, heard=None, error=(heard or {}).get("error"), reply="")
    for _ in range(100):  # the model may take a moment to answer
        time.sleep(0.2)
        try:
            if s.status()["seq"] > before:
                break
        except Exception:
            pass
    st = s.wait_idle()
    return dict(said=text, heard=heard, reply=st["last"])


def show(r):
    print(f"  said : {r['said']}\n  heard: {r['heard'] if r['heard'] else 'NOTHING (' + str(r.get('error')) + ')'}\n  agent: {r['reply'][:150]}\n")


SINGLE = [  # (spoken sentence, start page, check)
    ("take me to the careers page", "/", lambda s, r: s.path() == "/careers.html"),
    ("where is your headquarters", "/", lambda s, r: "bengaluru" in r["reply"].lower()),
    ("what are your support hours", "/", lambda s, r: "9 am" in r["reply"].lower()),
    ("how much do machine learning interns get paid", "/", lambda s, r: "40,000" in r["reply"]),
    ("how many employees do you have", "/", lambda s, r: "42" in r["reply"]),
    ("do you offer health insurance", "/", lambda s, r: "couldn't find" in r["reply"].lower()),
    ("apply for the data analyst role", "/", lambda s, r: s.path() == "/apply/data-analyst-intern"),
    ("I want to book a demo", "/", lambda s, r: s.path() == "/book.html"),
    ("I want to send you a message", "/", lambda s, r: s.path() == "/contact.html"),
    ("show me the about page", "/", lambda s, r: s.path() == "/about.html"),
]


def apply_by_voice(browser):
    """The flagship flow with every turn spoken, including a question asked in the middle of the form."""
    off = E.log_len()
    s = E.Sess(browser, "/")
    turns = [speak(s, "apply for the data analyst role")]
    show(turns[-1])
    asked_aside = False
    for _ in range(25):
        st = s.status()
        if not st["task"]:
            break
        if st["awaiting"] == "answer" and not asked_aside and len(turns) >= 3:
            asked_aside = True
            text = "what is the stipend"
        elif st["awaiting"] == "confirm":
            text = "yes submit it"
        else:
            text = E.default_answer(st["last"], st["awaiting"])
            if text == "yes":  # the synthetic voice's bare "yes" is not recognised (see README)
                text = "yes please"
        turns.append(speak(s, text))
        show(turns[-1])
        if turns[-1]["heard"] is None:
            continue
        if len(turns) > 3 and len({(t["said"], t["reply"]) for t in turns[-3:]}) == 1:  # stuck on one question
            break
    time.sleep(1)
    posts = E.read_posts(off)
    s.close()
    return dict(turns=turns, submissions=len(posts), fields=posts[-1]["fields"] if posts else None)


def main():
    env = dict(os.environ, SIFRA_SUBMISSIONS=str(E.RES / "submissions.jsonl"))
    srv = subprocess.Popen([sys.executable, str(E.ROOT / "server.py"), str(E.PORT)], env=env)
    time.sleep(1.2)
    out = {}
    try:
        with sync_playwright() as p:
            b = p.chromium.launch(channel="chrome", headless=True, args=["--autoplay-policy=no-user-gesture-required"])
            print("=== single spoken requests")
            single = []
            for text, start, check in SINGLE:
                s = E.Sess(b, start)
                try:
                    r = speak(s, text)
                    time.sleep(0.5)
                    s.wait_idle()
                    r["ok"] = bool(r["heard"]) and bool(check(s, r))
                except Exception as e:
                    r = dict(said=text, heard=None, reply="", ok=False, error=str(e)[:120])
                print("ok" if r["ok"] else "MISS")
                show(r)
                single.append(r)
                s.close()
            print("=== full job application by voice")
            flow = apply_by_voice(b)
            b.close()
    finally:
        srv.terminate()
        srv.wait()
    out = dict(single=single, apply=flow)
    (E.RES / "voice_eval.json").write_text(json.dumps(out, indent=1), encoding="utf-8")
    print(f"single spoken requests: {sum(r['ok'] for r in single)}/{len(single)}")
    print(f"voice application: {len(flow['turns'])} spoken turns, {flow['submissions']} submission(s)")
    print("server received:", json.dumps(flow["fields"], indent=1))


if __name__ == "__main__":
    main()
