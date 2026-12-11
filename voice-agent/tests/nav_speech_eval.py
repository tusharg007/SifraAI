"""Does Sifra finish its sentence before it opens another page?

Before 12 Dec, "Opening Careers." was cut off: the page was left while the audio was still playing. This test turns
speech ON in a real Chrome (tests normally mute it), logs every audio clip's start and end and the moment the page is
left, and checks that no clip was still playing when the page went away.

    python tests/nav_speech_eval.py          (own server on port 8793; uses the server's voice, cached after one run)
"""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import run_eval as E  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

E.PORT = 8793
E.BASE = f"http://127.0.0.1:{E.PORT}"

# Speech on (navigator.webdriver hides it), and a log in localStorage that survives the page change.
PROBE = """
Object.defineProperty(navigator, 'webdriver', { get: () => false });
(() => {
  const log = e => { const l = JSON.parse(localStorage.getItem('probe') || '[]'); l.push(e); localStorage.setItem('probe', JSON.stringify(l)); };
  const active = new Set();
  const P = HTMLMediaElement.prototype, play = P.play;
  P.play = function () {
    if (!this.__probed) {
      this.__probed = 1;
      this.addEventListener('playing', () => { active.add(this); log({ e: 'start', t: Date.now(), page: location.pathname }); });
      const stop = how => () => { if (active.delete(this)) log({ e: how, t: Date.now(), page: location.pathname }); };
      this.addEventListener('ended', stop('end')); this.addEventListener('pause', stop('pause'));
    }
    return play.apply(this, arguments);
  };
  addEventListener('pagehide', () => log({ e: 'leave', t: Date.now(), page: location.pathname, playing: active.size }));
})();
"""

CASES = [  # (start page, what the visitor says, where Sifra should end up)
    ("/", "open the careers page", "/careers.html"),
    ("/", "take me to the contact page", "/contact.html"),
    ("/careers.html", "open the ML engineer intern role", "/careers/ml-engineer-intern.html"),
]


def run_case(b, start, said, dest):
    ctx = b.new_context()
    ctx.add_init_script(PROBE)
    page = ctx.new_page()
    page.goto(E.BASE + start)
    page.wait_for_function("window.__sifra")
    page.evaluate("localStorage.setItem('probe', '[]')")
    time.sleep(8)                                  # let the greeting finish, so only the navigation sentence counts
    page.evaluate("localStorage.setItem('probe', '[]')")
    page.evaluate(f"window.__sifra.hear({json.dumps(said)})")
    try:
        page.wait_for_url("**" + dest, timeout=15000)
    except Exception:
        pass
    time.sleep(1)
    log = page.evaluate("JSON.parse(localStorage.getItem('probe') || '[]')")
    ctx.close()
    leave = next((x for x in log if x["e"] == "leave"), None)
    started = [x for x in log if x["e"] == "start" and x["page"] == start]
    ok = leave is not None and leave["playing"] == 0 and bool(started)
    note = (f"{len(started)} clip(s) started before leaving, {leave['playing']} still playing when the page was left"
            if leave else "never left the page")
    return dict(name=f"{said!r} -> {dest}", ok=ok, note=note, log=log)


def main():
    env = dict(os.environ, SIFRA_RECORD_SESSIONS="0", SIFRA_DEMO_TURNS="0")
    srv = subprocess.Popen([sys.executable, str(E.ROOT / "server.py"), str(E.PORT)], env=env,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    E.wait_up(E.PORT)
    rows = []
    try:
        with sync_playwright() as p:
            b = p.chromium.launch(channel="chrome", headless=True, args=["--autoplay-policy=no-user-gesture-required"])
            for c in CASES:
                rows.append(run_case(b, *c))
                print(("PASS " if rows[-1]["ok"] else "FAIL ") + rows[-1]["name"], "|", rows[-1]["note"])
            b.close()
    finally:
        srv.terminate(); srv.wait()
    print(f"TOTAL {sum(r['ok'] for r in rows)}/{len(rows)}")
    (E.ROOT / "results" / "nav_speech_eval.json").write_text(json.dumps(rows, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
