"""Screenshots for the README, taken from real runs: a local server, real Chrome, and Sifra doing the work
(typed turns through the page's own hear(), the same path a spoken turn takes after hearing).

    python tests/screenshots.py          -> docs/screenshots/*.png

Uses test data only (Asha Verma, asha.test@example.com). Session recording is off for these runs.
"""
import os
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import run_eval as E  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

E.PORT = 8797
E.BASE = f"http://127.0.0.1:{E.PORT}"
OUT = E.ROOT / "docs" / "screenshots"
OUT.mkdir(parents=True, exist_ok=True)
SCRATCH = Path(os.environ.get("TEMP", ".")) / "sifra-shots"
SCRATCH.mkdir(exist_ok=True)


def tab(s, name):
    s.page.click(f'.sf-tab[data-tab="{name}"]')
    time.sleep(0.6)


def shot(s, name):
    time.sleep(0.8)
    s.page.screenshot(path=str(OUT / name))
    print("saved", name)


def main():
    env = dict(os.environ, SIFRA_RECORD_SESSIONS="0", SIFRA_DEMO_TURNS="0",
               SIFRA_TRACES=str(SCRATCH / "traces.jsonl"), SIFRA_SUBMISSIONS=str(SCRATCH / "submissions.jsonl"))
    srv = subprocess.Popen([sys.executable, str(E.ROOT / "server.py"), str(E.PORT)], env=env,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    E.wait_up(E.PORT)
    try:
        with sync_playwright() as p:
            b = p.chromium.launch(channel="chrome", headless=True)

            def sess(path):
                s = E.Sess.__new__(E.Sess)
                s.ctx = b.new_context(viewport={"width": 1366, "height": 820}, device_scale_factor=1.5)
                s.page = s.ctx.new_page()
                s.page.goto(E.BASE + path)
                s.page.wait_for_function("window.__sifra")
                s.turns, s.transcript, s.t0 = 0, [], time.time()
                return s

            # 1. a question answered, Voice tab
            s = sess("/")
            s.say("where is your headquarters?")
            tab(s, "voice"); shot(s, "01-voice-answer.png")
            # 2. a conversation with a follow-up, Chat tab
            s.say("what is the stipend for the ML engineer intern?")
            s.say("and where is that role based?")
            s.say("what is the difference between the ML engineer intern and the backend engineer intern?")
            tab(s, "chat"); shot(s, "02-chat-memory.png")
            # 6. the trace of those turns
            tab(s, "trace"); time.sleep(1.5); shot(s, "06-trace.png")
            s.close()

            # 3. filtering the careers page by voice
            s = sess("/careers.html")
            s.say("show me engineering roles only")
            tab(s, "voice"); shot(s, "03-careers-filter.png")
            s.close()

            # 4 + 5. an application: a misheard name corrected mid-form, then the read-back before submitting
            s = sess("/")
            s.say("apply for the data analyst role")
            s.say("Tushal Gosh")
            s.say("correct my name")
            s.say("A-S-H-A V-E-R-M-A")
            s.say("asha dot test at example dot com")
            tab(s, "chat"); shot(s, "04-form-correction.png")
            for _ in range(12):
                st = s.status()
                if st["awaiting"] == "confirm" or not st["task"]:
                    break
                s.say(E.default_answer(st["last"], st["awaiting"]))
            tab(s, "chat"); shot(s, "05-read-back.png")
            s.close()
            b.close()
    finally:
        srv.terminate(); srv.wait()


if __name__ == "__main__":
    main()
