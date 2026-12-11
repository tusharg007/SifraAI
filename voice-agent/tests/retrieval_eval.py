"""Does sending only the relevant part of the site keep answers right while using fewer tokens?

The page sends every sentence of the site with each question (up to 7,000 characters, ~1,750 tokens). On Groq's free
tier (8,000 tokens a minute) that is why a few quick questions in a row ran out and the weaker backup model answered.
Here the same questions are answered twice, in-process, through llm.answer: with the whole site, and with retrieval
(the best-matching sentences, and the whole site again only if the model then can't find the answer).

    python tests/retrieval_eval.py              development set (questions from model_eval.py)
    python tests/retrieval_eval.py --new        questions written after retrieval was finished, run once
"""
import json
import os
import statistics
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT)); sys.path.insert(0, str(ROOT / "tests"))
for line in (ROOT / ".env").read_text(encoding="utf-8").splitlines():   # same keys the server uses; never printed
    if "=" in line and not line.lstrip().startswith("#"):
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip())
os.environ["SIFRA_NO_LOCAL_LLM"] = "1"           # hosted models only, as on Render

import model_eval as M  # noqa: E402
import run_eval as E  # noqa: E402

NF = M.NF
NEW = [  # written after the retrieval code was done; not used to tune it
    ("what kind of robots does your software run?", ["warehouse"]),
    ("how many robots do your customers usually have?", ["20", "400"]),
    ("what's the address of your Bengaluru office?", ["orchard", "tech park"]),
    ("is the ML internship in Pune?", ["bengaluru", "no"]),
    ("what will the backend intern build?", ["api", "control room"]),
    ("is there a stipend for interns?", ["40,000", "40000", "yes"]),
    ("are the internships remote?", ["on-site", "onsite", "on site", "no"]),
    ("what time does support close?", ["6 pm", "6pm", "6:00"]),
    ("do you work on weekends?", ["monday to friday", "monday", NF]),
    ("what does the starter kit cost?", ["24,999", "24999"]),
    ("what teams are hiring?", ["engineering", "data", "research", "finance"]),
    ("in which cities do you hire?", ["bengaluru", "pune"]),
    ("how old is the company?", ["2019"]),
    ("what's the support email?", ["support@brightwave"]),
    ("who founded the company?", [NF]),
    ("do you have a London office?", ["no", NF]),
    ("what programming languages do you use?", [NF, "python"]),
    ("what is the dress code?", [NF]),
    ("how many interns do you hire each year?", [NF]),
    ("does the data analyst role need SQL?", [NF, "sql"]),
]


def corpus():
    """The exact 'pages' the page sends with a question, captured from a real Chrome run."""
    port = 8794
    srv = subprocess.Popen([sys.executable, str(ROOT / "server.py"), str(port)], env=dict(os.environ, SIFRA_NO_VOICE="1"),
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    E.wait_up(port)
    try:
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            b = p.chromium.launch(channel="chrome", headless=True)
            pg = b.new_page()
            got = {}
            pg.on("request", lambda r: got.setdefault("body", r.post_data) if "answer_stream" in r.url else None)
            pg.goto(f"http://127.0.0.1:{port}/")
            pg.wait_for_function("window.__sifra")
            pg.evaluate("window.__sifra.hear('where is your headquarters?')")
            for _ in range(60):
                if "body" in got:
                    break
                time.sleep(0.5)
            b.close()
        return json.loads(got["body"])["pages"]
    finally:
        srv.terminate(); srv.wait()


def judge(reply, want):
    r = reply.lower()
    return any(w.lower() in r for w in want)


def run(questions, pages, mode):
    import llm
    import models
    os.environ["SIFRA_RETRIEVE"] = mode
    rows = []
    for q, want in questions:
        for attempt in range(3):
            t = time.time()
            try:
                a = llm.answer(q, pages, [])
                break
            except RuntimeError as e:          # every model rate-limited: wait and retry, don't score it as wrong
                a = f"ERROR {e}"[:200]; time.sleep(20)
        info = models.last()
        rows.append(dict(q=q, ok=judge(a, want), reply=a, ms=round((time.time() - t) * 1000), model=info.get("model"),
                         prompt_tokens=info.get("prompt_tokens"), retrieval=info.get("retrieval")))
        print(f"  {'PASS' if rows[-1]['ok'] else 'FAIL'} [{mode}] {q[:50]:50} {rows[-1]['prompt_tokens']} tok  {a[:70]}")
        time.sleep(1.5)                        # stay under the free tier's per-minute limits
    return rows


def main():
    new = "--new" in sys.argv
    qs = NEW if new else M.QUESTIONS + M.HELDOUT_QUESTIONS
    pages = corpus()
    site = sum(len(p["text"]) for p in pages)
    print(f"site text: {len(pages)} pages, {site} characters")
    out = {"site_chars": site}
    for mode in ([m for m in ("0", "1") if os.environ.get("ONLY", m) == m]):
        rows = run(qs, pages, mode)
        toks = [r["prompt_tokens"] for r in rows if r["prompt_tokens"]]
        out[mode] = dict(rows=rows, correct=sum(r["ok"] for r in rows), n=len(rows),
                         median_prompt_tokens=statistics.median(toks) if toks else None,
                         median_ms=statistics.median(r["ms"] for r in rows),
                         full_site_retries=sum(1 for r in rows if (r["retrieval"] or {}).get("retried_full")))
        print(f"{'retrieval' if mode == '1' else 'whole site'}: {out[mode]['correct']}/{len(rows)} correct, "
              f"median prompt {out[mode]['median_prompt_tokens']} tokens, median {out[mode]['median_ms']} ms, "
              f"whole-site retries {out[mode]['full_site_retries']}")
    (ROOT / "results" / ("retrieval_eval_new.json" if new else "retrieval_eval.json")).write_text(json.dumps(out, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
