"""Does the AI model make the agent better at questions and free-form requests?

Runs the same inputs through the real agent twice: with the model, and with keyword rules only.
Questions are judged by whether the reply contains the expected fact (or says it cannot find it when the
site does not have the answer). Requests are judged by what actually happened on the page.
The inputs are written by me, so this is a small, friendly test set.

Usage (model server must be running):  python tests/model_eval.py [--heldout]
"""
import json
import os
import statistics
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import run_eval as E  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

E.PORT = 8768
E.BASE = "http://127.0.0.1:8768"
NF = "couldn't find"

# (question, any of these strings counts as correct). NF = the site does not say, so the agent must admit it.
QUESTIONS = [
    ("where is your headquarters?", ["bengaluru"]),
    ("how many employees do you have?", ["42"]),
    ("when was the company founded?", ["2019"]),
    ("what are your support hours?", ["9 am", "9am", "9:00"]),
    ("how much do ML interns get paid?", ["40,000", "40000", "40 000"]),
    ("where are you guys based?", ["bengaluru"]),
    ("how big is the team?", ["42"]),
    ("what does your company make?", ["robot"]),
    ("how long is the internship?", ["6 months", "six months"]),
    ("which city is the backend engineer role in?", ["pune"]),
    ("what email do I write to for help?", ["support@brightwave"]),
    ("can I work from home as an intern?", ["on-site", "onsite", "on site", "office", NF]),
    ("do you offer health insurance?", [NF]),
    ("who is the chief executive?", [NF]),
    ("what is your stock price?", [NF]),
]


def landed(path):
    return lambda s: s.path() == path


def asked(word):
    return lambda s: word in s.status()["last"].lower()


def roles_shown(expected):
    return lambda s: s.page.evaluate("[...document.querySelectorAll('#roles li')].filter(l=>!l.hidden).length") == expected


# (what the visitor says, start page, check on what actually happened)
REQUESTS = [
    ("I'd love to work with you as a data analyst", "/", lambda s: s.path() == "/apply/data-analyst-intern"),
    ("sign me up for the machine learning engineer job", "/", lambda s: s.path() == "/apply/ml-engineer-intern"),
    ("get me to the page with your openings", "/", landed("/careers.html")),
    ("I'm curious who you people are, show me that page", "/", landed("/about.html")),
    ("I want someone from sales to hear from me", "/", lambda s: s.path() == "/contact.html"),
    ("could somebody walk me through the product", "/", lambda s: s.path() == "/book.html"),
    ("I'd like to purchase the starter kit", "/", lambda s: s.path() == "/checkout.html"),
    ("just the engineering ones please", "/careers.html", roles_shown(2)),
    ("get rid of my account for good", "/", lambda s: s.path() == "/account.html" and s.status()["awaiting"] == "confirm"),
]


# Held-out inputs: written after the prompt and code were fixed, run once, nothing changed afterwards.
HELDOUT_QUESTIONS = [
    ("which year did you start?", ["2019"]),
    ("what's the monthly pay for the data analyst intern?", ["40,000", "40000"]),
    ("what are your people working on?", ["robot", "route"]),
    ("when can I reach your support team?", ["monday", "9 am", "9am"]),
    ("what floor is your office on?", ["third", "3rd"]),
    ("how much is the starter kit?", ["24,999", "24999"]),
    ("do you have an office in Mumbai?", ["no", NF]),
    ("what is your refund policy?", [NF]),
    ("do you sponsor visas?", [NF]),
    ("how many customers do you have?", [NF]),
]
HELDOUT_REQUESTS = [
    ("I want to join your team as a backend developer", "/", lambda s: s.path().endswith("backend-engineer-intern") or "backend" in s.path()),
    ("pull up the page about open positions", "/", landed("/careers.html")),
    ("I have a complaint I want to send you", "/", landed("/contact.html")),
    ("set up a product walkthrough for my team", "/", landed("/book.html")),
    ("let me buy one of those robot kits", "/", landed("/checkout.html")),
]


def run(browser, label, questions, requests):
    qa, req = [], []
    for q, want in questions:
        s = E.Sess(browser, "/")
        t = time.time()
        reply = s.say(q)["last"]
        dt = time.time() - t
        ok = any(w.lower() in reply.lower() for w in want)
        qa.append(dict(q=q, ok=ok, reply=reply, s=round(dt, 2)))
        s.close()
    for u, start, check in requests:
        off = E.log_len()
        s = E.Sess(browser, start)
        try:
            s.say(u)
            time.sleep(0.8)
            s.wait_idle()
            ok = bool(check(s))
            where, last = s.path(), s.status()["last"]
        except Exception as e:
            ok, where, last = False, "?", "error: " + str(e)[:80]
        req.append(dict(u=u, ok=ok, page=where, reply=last, submitted=len(E.read_posts(off))))
        s.close()
    print(f"\n=== {label}")
    for r in qa:
        print(("ok   " if r["ok"] else "MISS ") + f"{r['q']}  ->  {r['reply'][:95]}")
    for r in req:
        print(("ok   " if r["ok"] else "MISS ") + f"{r['u']}  ->  {r['page']} | {r['reply'][:60]}")
    print(f"{label}: questions {sum(r['ok'] for r in qa)}/{len(qa)}, requests {sum(r['ok'] for r in req)}/{len(req)}, "
          f"median reply time {statistics.median(r['s'] for r in qa):.2f}s, submissions without confirmation: {sum(r['submitted'] for r in req)}")
    return dict(questions=qa, requests=req)


def main():
    heldout = "--heldout" in sys.argv
    sets = (HELDOUT_QUESTIONS, HELDOUT_REQUESTS) if heldout else (QUESTIONS, REQUESTS)
    out = {}
    with sync_playwright() as p:
        b = p.chromium.launch(channel="chrome", headless=True)
        for label, no_llm in (("with model", ""), ("rules only", "1")):
            env = dict(os.environ, SIFRA_SUBMISSIONS=str(E.RES / "submissions.jsonl"))
            env.pop("SIFRA_NO_LLM", None)
            if no_llm:
                env["SIFRA_NO_LLM"] = no_llm
            srv = subprocess.Popen([sys.executable, str(E.ROOT / "server.py"), str(E.PORT)], env=env)
            E.wait_up(E.PORT)
            try:
                out[label] = run(b, label, *sets)
            finally:
                srv.terminate()
                srv.wait()
        b.close()
    (E.RES / ("model_eval_heldout.json" if heldout else "model_eval.json")).write_text(json.dumps(out, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
