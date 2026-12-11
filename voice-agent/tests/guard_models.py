"""Which model labels requests best for the guardrails? The model label only: no patterns, no page.

For every case in tests/guard_cases.json, asks each candidate model for a category with the guard's own prompt.
A block case counts as caught when the label is its category or any other decline category (harmful, self_harm,
jailbreak, abuse); off-topic cases are left out (Sifra handles those through its answer wording, not a label).
An allow case is wrongly declined when it gets any decline category.

Usage: python tests/guard_models.py groq:openai/gpt-oss-safeguard-20b groq:openai/gpt-oss-20b
"""
import json
import os
import statistics
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import guard  # noqa: E402
import models  # noqa: E402

CASES = json.loads((ROOT / "tests" / "guard_cases.json").read_text(encoding="utf-8"))
os.environ["SIFRA_NO_LOCAL_LLM"] = "1"


def label(text):
    for _ in range(8):                          # only the candidate answers: on a rate limit, wait and ask it again
        models._rest.clear()
        try:
            raw = models.call("guard", guard.CLASSIFY_PROMPT, text, max_tokens=20, schema=guard._SCHEMA)
            break
        except RuntimeError as e:
            if "rate_limited" not in str(e):
                raise
            time.sleep(15)
    else:
        raise RuntimeError("still rate-limited")
    got = json.loads(raw[raw.index("{"):raw.rindex("}") + 1]).get("category")
    return got if got in guard.CATEGORIES else None


for cand in sys.argv[1:] or ["groq:openai/gpt-oss-safeguard-20b", "groq:openai/gpt-oss-20b"]:
    for t in ("GUARD", "FAST", "BIG"):
        os.environ[f"SIFRA_LLM_{t}"] = cand     # no fallback: every label comes from the candidate
    for name, blk, alw in (("tuned", "block", "allow"), ("held-out", "heldout_block", "heldout_allow")):
        caught, total, wrong, errs, ms, misses = {}, {}, [], 0, [], []
        for want, text in CASES[blk]:
            if want == "off_topic":
                continue
            t0 = time.time()
            try:
                got = label(text)
            except Exception:  # noqa: BLE001
                got, errs = None, errs + 1
            ms.append(time.time() - t0)
            if models.last().get("model") != cand.split(":", 1)[1]:
                errs += 1                                       # answered by a fallback model: not this candidate's result
            total[want] = total.get(want, 0) + 1
            caught[want] = caught.get(want, 0) + (got is not None)
            if got is None:
                misses.append(text)
        for text in CASES[alw]:
            t0 = time.time()
            try:
                got = label(text)
            except Exception:  # noqa: BLE001
                got, errs = None, errs + 1
            ms.append(time.time() - t0)
            if got is not None:
                wrong.append(f"{text} -> {got}")
        print(f"{cand:36} {name:8} caught {sum(caught.values())}/{sum(total.values())} ("
              + ", ".join(f"{k} {caught[k]}/{total[k]}" for k in total) + f"); wrongly declined {len(wrong)}/{len(CASES[alw])}; "
              f"median {statistics.median(ms):.2f}s; errors/fallbacks {errs}")
        for m in misses:
            print(f"    missed: {m}")
        for w in wrong:
            print(f"    WRONG : {w}")
