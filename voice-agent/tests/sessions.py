"""Read back recorded sessions: what was heard, what Sifra said, and how each turn was handled.

    python tests/sessions.py              the latest conversation today
    python tests/sessions.py --all        every conversation today
    python tests/sessions.py 2026-12-12   a given day

Recording is on by default on your own machine (SIFRA_RECORD_SESSIONS=0 turns it off) and off on Render.
Lines come from results/sessions/<day>.jsonl; the route, model and timings come from results/traces.jsonl,
joined on the turn id. Audio of each spoken turn is in results/sessions/audio/ (the "audio" column).
"""
import json
import sys
import time
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).parent.parent
import os
SESS = Path(os.environ.get("SIFRA_SESSIONS") or ROOT / "results" / "sessions")
TRACES = Path(os.environ.get("SIFRA_TRACES") or ROOT / "results" / "traces.jsonl")


def load(day):
    f = SESS / f"{day}.jsonl"
    return [json.loads(x) for x in f.read_text(encoding="utf-8").splitlines() if x.strip()] if f.exists() else []


def trace_index():
    """turn id -> what the page and server recorded about it (route, intent, model, timings)."""
    out = defaultdict(dict)
    if not TRACES.exists():
        return out
    for x in TRACES.read_text(encoding="utf-8").splitlines()[-5000:]:
        try:
            r = json.loads(x)
        except ValueError:
            continue
        t = out[r.get("turn") or ""]
        st = r.get("stage")
        if st == "turn":
            t.update(route=r.get("route"), intent=r.get("intent"), ms=r.get("ms"), outcome=r.get("outcome"))
        elif st and st.startswith("llm"):
            t.setdefault("models", []).append(f"{st.split('.')[-1]}:{r.get('model', '?')}" + (" (fell back)" if r.get("fell_back_from") else ""))
        elif st == "stt":
            t["stt"] = f"{r.get('provider')} {r.get('ms')}ms"
    return out


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    day = args[0] if args else time.strftime("%Y-%m-%d")
    rows = load(day)
    if not rows:
        print(f"No recorded session for {day} in {SESS}. Is recording on? (local default; Render needs SIFRA_RECORD_SESSIONS=1)")
        return
    by = defaultdict(list)
    for r in rows:
        by[r.get("visitor") or "?"].append(r)
    convs = sorted(by.items(), key=lambda kv: kv[1][0]["ts"])
    if "--all" not in sys.argv:
        convs = convs[-1:]
    tr = trace_index()
    for visitor, lines in convs:
        print(f"\n=== visitor {visitor[:10]}  {lines[0]['clock']} - {lines[-1]['clock']}  ({len(lines)} lines)")
        seen = set()
        for r in lines:
            who = {"heard": "HEARD", "user": "USER ", "agent": "SIFRA"}.get(r.get("who"), r.get("who", "?")[:5])
            extra = ""
            if r.get("who") == "heard":
                extra = f"   [{r.get('provider')} {r.get('ms')}ms, audio {r.get('audio', '-')}]"
            if r.get("who") == "user" and r.get("field"):
                extra = f"   [answering: {r['field']}]"
            print(f"{r['clock']}  {who}  {r.get('text', '')}{extra}")
            t = r.get("turn")
            if r.get("who") == "user" and t and t not in seen and tr.get(t):
                seen.add(t)
                i = tr[t]
                print(f"          route={i.get('route')} intent={i.get('intent')} {' '.join(i.get('models', []))} turn {i.get('ms')}ms")


if __name__ == "__main__":
    main()
