"""Model routing test: which tier each question goes to, and whether fallback works when a free provider fails.

Part 1 needs nothing running: it checks the fast/big decision on labelled questions.
Part 2 starts three fake providers on this machine (one rate-limited, one with a retired model name, one that is
down) in front of the local model, and checks that answers still arrive, from the right model, with the failure
recorded, and that a rate-limited provider is rested instead of being tried again on the next turn.

Usage (local model server on port 18090 must be running for part 2):  python tests/tier_eval.py
"""
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import models  # noqa: E402

FAST = ["what are your support hours?", "how much does the ML intern role pay?", "where is your headquarters?",
        "and the email?", "tell me about the voice AI research intern role", "is the role remote or on-site?",
        "how many employees do you have?", "who founded the company?", "do you offer health insurance?",
        "what does the company do?"]
BIG = ["compare the ML and data analyst roles", "which role should I pick as a fresher who knows SQL?",
       "what is the stipend and where is the office?", "explain what the company does",
       "why should I join you", "what's the difference between the backend and ML internships?",
       "give me an overview of all the open roles", "is the role remote? and how much does it pay?",
       "I am a final year student who has done two projects in python and some dashboards in power bi and I want to know what fits",
       "walk me through the application process"]


def part1():
    miss = [(q, "fast") for q in FAST if models.pick_tier(q)[0] != "fast"] + [(q, "big") for q in BIG if models.pick_tier(q)[0] != "big"]
    for q, want in miss:
        print(f"  MISS want {want}: {q}")
    print(f"tier decision: {len(FAST) + len(BIG) - len(miss)}/{len(FAST) + len(BIG)} "
          f"(fast {sum(models.pick_tier(q)[0] == 'fast' for q in FAST)}/{len(FAST)}, big {sum(models.pick_tier(q)[0] == 'big' for q in BIG)}/{len(BIG)})")


def fake(code, retry_after=None):
    class H(BaseHTTPRequestHandler):
        hits = 0
        def do_POST(self):
            H.hits += 1
            self.rfile.read(int(self.headers.get("Content-Length") or 0))
            self.send_response(code)
            if retry_after:
                self.send_header("Retry-After", str(retry_after))
            self.send_header("Content-Type", "application/json"); self.end_headers()
            self.wfile.write(json.dumps({"error": {"message": f"fake {code}"}}).encode())
        def log_message(self, *a):
            pass
    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, H


def part2():
    limited, lim_h = fake(429, retry_after=60)
    retired, ret_h = fake(400)
    models.PROVIDERS["limited"] = {"url": f"http://127.0.0.1:{limited.server_port}/v1", "key_env": None}
    models.PROVIDERS["retired"] = {"url": f"http://127.0.0.1:{retired.server_port}/v1", "key_env": None}
    models.PROVIDERS["down"] = {"url": "http://127.0.0.1:9/v1", "key_env": None}
    os.environ["SIFRA_LLM_FAST"] = "limited:fast-model,retired:old-model,down:any,local:sifra-local"
    os.environ["SIFRA_LLM_BIG"] = "retired:old-big,local:sifra-local"
    ok = 0
    system = "Answer in one short sentence."
    t0 = time.time(); a = models.call("fast", system, "Say hello.")
    u = models.last(); t1 = time.time() - t0
    good = bool(a) and u["provider"] == "local" and {"limited:fast-model", "retired:old-model", "down:any"} <= set(u["fell_back_from"])
    ok += good; print(f"  {'ok  ' if good else 'MISS'} fast, three providers failing: answered by {u['provider']} in {t1:.2f}s, fell back from {u['fell_back_from']}")
    hits = lim_h.hits
    a = models.call("fast", system, "Say hello again.")
    good = lim_h.hits == hits and models.last()["provider"] == "local"
    ok += good; print(f"  {'ok  ' if good else 'MISS'} next turn skips the rate-limited and retired providers (rested): limited hit {lim_h.hits - hits} more time(s)")
    models._rest.clear()                      # fresh start, so the retired big model is tried (and fails) again
    t0 = time.time(); pieces = list(models.call("big", system, "Name two colours.", stream=True)); u = models.last()
    good = bool("".join(pieces)) and u["provider"] == "local" and "retired:old-big" in u["fell_back_from"]
    ok += good; print(f"  {'ok  ' if good else 'MISS'} big, streamed, retired model first: {len(pieces)} pieces from {u['provider']} in {time.time() - t0:.2f}s, fell back from {u['fell_back_from']}")
    os.environ["SIFRA_LLM_FAST"] = "down:any"; os.environ["SIFRA_NO_LOCAL_LLM"] = "1"
    try:
        models.call("fast", system, "hi"); good = False
    except RuntimeError as e:
        good = "down:any" in str(e)
    ok += good; print(f"  {'ok  ' if good else 'MISS'} every provider down: clear error, no hang")
    print(f"fallback: {ok}/4")


if __name__ == "__main__":
    part1()
    part2()
