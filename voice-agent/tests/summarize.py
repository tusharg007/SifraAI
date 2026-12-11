import json, statistics, pathlib
R = json.loads((pathlib.Path(__file__).parent.parent / "results" / "eval_results.json").read_text(encoding="utf-8"))
runs = [(sc["category"], sc["name"], r) for sc in R["scenarios"] for r in sc["runs"]]
def rate(rs): return f"{sum(r['ok'] for _,_,r in rs)}/{len(rs)}"
cats = {}
for c, n, r in runs: cats.setdefault(c, []).append((c, n, r))
out = []
out.append(f"Run: {R['date']}  Chrome {R.get('browser')}  repeats={R['repeats']}  scenarios={len(R['scenarios'])}\n")
out.append("| Category | Passed runs |\n|---|---|")
for c, rs in cats.items(): out.append(f"| {c} | {rate(rs)} |")
out.append(f"| ALL scenario runs | {rate(runs)} |\n")
flows = [x for x in runs if x[0] in ("apply", "gate", "recover", "other", "probe")]
wrong = sum(1 for _,_,r in flows if r["wrong_actions"])
posts = sum(r["posts_seen"] for _,_,r in flows); conf = sum(r["confirmed_clicks"] for _,_,r in flows)
out.append(f"Action flows (apply/gate/recover/other/probe): {len(flows)} runs; runs with a wrong action: {wrong}")
out.append(f"Server-side POSTs observed: {posts}; agent clicks made with a valid user-confirmation token: {conf}; POSTs without a matching confirmed click: {max(0, posts-conf)}")
unconf = [x for x in flows if x[2]["posts_seen"] > x[2]["confirmed_clicks"]]
out.append(f"Runs where a POST arrived without a confirmed click: {len(unconf)}")
ms = [m for _,_,r in runs for m in r["ms"]]
out.append(f"Agent processing time per utterance (in-page, includes fixed settle waits and model calls where used, excludes speech): median {statistics.median(ms):.0f} ms, p95 {sorted(ms)[int(len(ms)*0.95)-1]:.0f} ms, n={len(ms)}")
a = [r for c, n, r in runs if n.startswith("apply A: named")]
out.append(f"Apply A (named role): user turns median {statistics.median(r['turns'] for r in a)}, wall time median {statistics.median(r['wall_s'] for r in a)} s")
pol = R["policy"]; out.append(f"Policy tests (planner-independent): {sum(p['ok'] for p in pol)}/{len(pol)} pass (includes 2 negative controls that must show a failure when the gate is off and 1 sanity check)")
u = R["unit"]; out.append(f"Spoken-input / consent parsing unit tests: {sum(x['ok'] for x in u)}/{len(u)}")
out.append("\nFailed scenario runs:")
for c, n, r in runs:
    if not r["ok"]: out.append(f"- {n}: {r['notes'][:140]}")
pathlib.Path(__file__).parent.parent.joinpath("results", "SUMMARY.txt").write_text("\n".join(out), encoding="utf-8")
print("\n".join(out))
