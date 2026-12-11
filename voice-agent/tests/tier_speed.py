"""Speed of each model a tier can use: time to the first written piece and to the full answer, on the same
answer prompt Sifra sends (site text + question). Usage: python tests/tier_speed.py [runs]"""
import os
import re
import statistics
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import llm  # noqa: E402
import models  # noqa: E402

RUNS = int(sys.argv[1]) if len(sys.argv) > 1 else 5
pages = []
for f in sorted((ROOT / "site").glob("*.html")):
    text = re.sub(r"<script.*?</script>|<style.*?</style>", " ", f.read_text(encoding="utf-8"), flags=re.S)
    pages.append({"title": f.stem, "text": re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", text))[:2500]})
QS = {"fast": "what are your support hours?", "big": "compare the ML engineer and data analyst internships"}
CANDIDATES = ["groq:openai/gpt-oss-20b", "groq:openai/gpt-oss-120b", "gemini:gemini-flash-lite-latest", "gemini:gemini-flash-latest", "local:sifra-local"]

for cand in CANDIDATES:
    for tier, q in QS.items():
        os.environ[f"SIFRA_LLM_{tier.upper()}"] = cand
        os.environ["SIFRA_NO_LOCAL_LLM"] = "1"
        first, total, err, text = [], [], None, ""
        for _ in range(RUNS):
            t0 = time.time(); got = None
            try:
                parts = []
                for piece in models.call(tier, llm.ANSWER_PROMPT, llm._prompt(q, pages, []), max_tokens=160, stream=True):
                    got = got or time.time() - t0
                    parts.append(piece)
                if models.last().get("fell_back_from"):
                    raise RuntimeError(models.last()["fell_back_from"])
                first.append(got or time.time() - t0); total.append(time.time() - t0); text = "".join(parts)
            except Exception as e:  # noqa: BLE001
                err = str(e)[:140]; break
        if first:
            print(f"{cand:34} {tier:4} first piece {statistics.median(first):.2f}s  full {statistics.median(total):.2f}s  (n={len(first)}) | {text[:90]!r}")
        else:
            print(f"{cand:34} {tier:4} FAILED: {err}")
