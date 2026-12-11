"""Local test server for the Sifra agent prototype.

Serves a fictional company site ("Brightwave Labs") and records every POST in a
JSON-lines file so the test harness can check ground truth: what was actually
submitted, and whether anything was submitted that should not have been.

Nothing here talks to a real company. Run:  python server.py [port]
Env: SIFRA_SUBMISSIONS = path of the JSON-lines log (default results/submissions.jsonl)
"""
import html
import itertools
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import guard
import models
import llm
import voice

# ---- demo limit: visitors without their own key get a few turns on the site owner's credits ----
DEMO_TURNS = int(os.environ.get("SIFRA_DEMO_TURNS", "0") or 0)   # 0 = no limit (local use, tests)
BEHIND_PROXY = bool(os.environ.get("RENDER") or os.environ.get("SIFRA_BEHIND_PROXY"))   # Render sets RENDER=true
_demo = {}        # (visitor id, ip) -> turns used
_paid = {}        # (visitor id, ip) -> server-paid calls (model, speech) used
_ip_turns = {}    # ip -> turns used across visitor ids (clearing storage does not reset the demo)
import threading as _threading
_demo_lock = _threading.Lock()
# A per-address rate limit on the endpoints that spend the owner's free quota (models, speech). The demo turn limit
# counts conversation turns per browser; this one also holds against a script that sends requests directly with a
# fresh browser id each time. A spoken turn makes about 6 such calls (hearing, routing, answer, a few sentences of
# speech), so 90 a minute is ~15 turns a minute, far above a person talking. Off locally (the tests are fast).
RATE_PER_MIN = int(os.environ.get("SIFRA_RATE_PER_MIN", "90" if BEHIND_PROXY else "0") or 0)
_rate = {}        # ip -> recent request times

ROOT = Path(__file__).parent
# Session recording for debugging: every line of the conversation (what was heard, what Sifra said) and the audio
# of each spoken turn, in results/sessions/. On by default on your own machine; off on a host (visitors' words
# would be stored there) unless SIFRA_RECORD_SESSIONS=1. SIFRA_RECORD_SESSIONS=0 turns it off locally.
_rec = os.environ.get("SIFRA_RECORD_SESSIONS", "")
RECORD = _rec == "1" or (_rec != "0" and not BEHIND_PROXY)
SESSIONS = Path(os.environ.get("SIFRA_SESSIONS", ROOT / "results" / "sessions"))
SITE = ROOT / "site"

# ---- observability: one JSON line per pipeline stage, tied to the page's turn id ----
# Holds timings, providers, fallbacks and errors only: never what anyone said, never keys or IP addresses.
TRACES = Path(os.environ.get("SIFRA_TRACES", ROOT / "results" / "traces.jsonl"))
_trace_lock = _threading.Lock()


def trace(turn, stage, **fields):
    rec = {"ts": round(time.time(), 3), "turn": (turn or "")[:40], "stage": stage}
    rec.update({k: v for k, v in fields.items() if v is not None})
    with _trace_lock:
        TRACES.parent.mkdir(parents=True, exist_ok=True)
        with TRACES.open("a", encoding="utf-8") as f:
            f.write(json.dumps(rec) + "\n")


TRACE_FIELDS = {"stage", "at", "ms", "ok", "provider", "cached", "error", "tool", "outcome", "verified", "why",
                "intent", "source", "sentences", "fell_back_from", "kind", "category", "retried", "gave_up", "tier", "model"}   # what a page may report (no text)


def _raise_later(e):
    """A generator that raises e when the stream starts, so the error goes out as the stream's error line."""
    raise e
    yield  # noqa


GUARD_POOL = __import__("concurrent.futures", fromlist=["ThreadPoolExecutor"]).ThreadPoolExecutor(max_workers=8)


def used():
    """Which tier and model the last model call on this request's thread used, and any it fell back from."""
    u = models.last()
    out = {"tier": u.get("tier"), "model": f"{u.get('provider')}:{u.get('model')}" if u.get("model") else None, "why": u.get("why")}
    if u.get("fell_back_from"):
        out["fell_back_from"] = u["fell_back_from"]
    if u.get("retrieval"):                     # how much of the site went to the model, and any whole-site retry
        out["retrieval"] = u["retrieval"]
    return {k: v for k, v in out.items() if v}


def session_line(rec, audio=None, ext="webm"):
    """Append one line to today's session log; with audio, save the clip beside it. Never raises."""
    if not RECORD:
        return
    try:
        day = time.strftime("%Y-%m-%d")
        (SESSIONS / "audio").mkdir(parents=True, exist_ok=True)
        rec = dict(rec, ts=round(time.time(), 3), clock=time.strftime("%H:%M:%S"))
        if audio:
            name = f"{day}_{time.strftime('%H%M%S')}_{(rec.get('turn') or 'noturn')[:12]}.{ext}"
            (SESSIONS / "audio" / name).write_bytes(audio)
            rec["audio"] = "audio/" + name
        with open(SESSIONS / f"{day}.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + chr(10))
    except Exception:
        pass


def pipeline():
    """Which component runs each stage right now (for the Trace tab and /api/config)."""
    d = voice.describe()
    return {"stt": d["stt"], "llm": models.describe(), "record": RECORD,
            "router": "rules first, model for the rest", "guard": "patterns, then a safety model's label (harmful, self-harm, jailbreak, abuse)",
            "tts": d["tts"]}
AGENT = ROOT / "agent"
LOG = Path(os.environ.get("SIFRA_SUBMISSIONS", ROOT / "results" / "submissions.jsonl"))

# slug -> (title, team, location, form variant, blurb)
ROLES = {
    "ml-engineer-intern": ("ML Engineer Intern", "Engineering", "Bengaluru", "A",
                           "Train and evaluate models that help warehouse robots plan routes."),
    "data-analyst-intern": ("Data Analyst Intern", "Data", "Bengaluru", "B",
                            "Turn fleet telemetry into dashboards the operations team uses daily."),
    "backend-engineer-intern": ("Backend Engineer Intern", "Engineering", "Pune", "C",
                                "Build the APIs that connect robots to the control room."),
    "voice-ai-research-intern": ("Voice AI Research Intern", "Research", "Bengaluru", "D",
                                 "Prototype voice commands for hands-free robot supervision."),
    "staff-accountant": ("Staff Accountant", "Finance", "Pune", "E",
                         "Own month-end close for the India entity."),
}

CSS = "/style.css"
NAV = ('<nav aria-label="Main"><a href="/">Home</a> <a href="/about.html">About</a> '
       '<a href="/careers.html">Careers</a> <a href="/contact.html">Contact</a> '
       '<a href="/book.html">Book a demo</a> <a href="/checkout.html">Order</a> '
       '<a href="/account.html">Account</a></nav>')
FOOT = ('<footer><p>Brightwave Labs is a fictional company used to test a website voice agent. '
        'Nothing submitted here goes anywhere except a local log file.</p></footer>')
# Test hooks that can switch off the confirmation gate or mint a confirmation token exist only on pages the server
# marks for testing: locally by default, never behind a proxy unless SIFRA_TEST_HOOKS=1.
TEST_HOOKS = os.environ.get("SIFRA_TEST_HOOKS", "0" if BEHIND_PROXY else "1") == "1"
AGENT_TAG = ('<script src="/agent/sifra-agent.js" data-site-name="Brightwave Labs" ' + ('data-test-hooks ' if TEST_HOOKS else '') +
             'data-pages=\'[{"name":"Careers","path":"/careers.html","keywords":["careers","jobs","openings","hiring"]},'
             '{"name":"Contact","path":"/contact.html","keywords":["contact","reach","support"]},'
             '{"name":"About","path":"/about.html","keywords":["about","company","who we are"]}]\'></script>')


def page(title, body):
    return (f'<!doctype html><html lang="en"><head><meta charset="utf-8"><title>{html.escape(title)}</title>'
            f'<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="{CSS}"></head>'
            f'<body><header><strong>Brightwave Labs</strong> {NAV}</header><main>{body}</main>{FOOT}{AGENT_TAG}</body></html>')


def val(v, k):
    return html.escape(v.get(k, [""])[0] if isinstance(v.get(k), list) else v.get(k, ""))


def role_page(slug):
    title, team, loc, variant, blurb = ROLES[slug]
    body = (f'<h1>{html.escape(title)}</h1><p><strong>Team:</strong> {team}. <strong>Location:</strong> {loc} (on-site). '
            f'<strong>Duration:</strong> 6 months. <strong>Stipend:</strong> INR 40,000 per month.</p>'
            f'<p>{html.escape(blurb)}</p>'
            f'<p><a href="/apply/{slug}">Apply now</a></p>')
    return page(title, body)


def apply_form(slug, values=None, errors=None, step_hint=None):
    title, team, loc, variant, _ = ROLES[slug]
    v = values or {}
    g = lambda k: html.escape(v.get(k, ""))
    alert = ""
    if errors:
        alert = '<div role="alert" class="error">' + "<br>".join(html.escape(e) for e in errors) + "</div>"
    head = f'<h1>Apply: {html.escape(title)}</h1>{alert}'
    action = f'/api/apply/{slug}'

    if variant == "A":  # explicit <label for>, file upload, radio fieldset, consent
        form = f'''<form method="post" action="{action}" enctype="multipart/form-data">
<p><label for="fn">Full name</label><input id="fn" name="full_name" required value="{g('full_name')}"></p>
<p><label for="em">Email address</label><input id="em" name="email" type="email" required value="{g('email')}"></p>
<p><label for="ph">Phone number</label><input id="ph" name="phone" type="tel" required pattern="[0-9]{{10}}" value="{g('phone')}"></p>
<p><label for="col">College</label><input id="col" name="college" required value="{g('college')}"></p>
<p><label for="gy">Graduation year</label><input id="gy" name="grad_year" type="number" required value="{g('grad_year')}"></p>
<p><label for="cv">Resume (PDF)</label><input id="cv" name="resume" type="file" accept=".pdf"></p>
<p><label for="why">Why do you want to join us?</label><textarea id="why" name="why" required>{g('why')}</textarea></p>
<p><label for="st">When can you start?</label><select id="st" name="start" required><option value="">Choose</option>
<option>Immediately</option><option>Within 1 month</option><option>After 1 month</option></select></p>
<fieldset><legend>Can you work from our Bengaluru office?</legend>
<label><input type="radio" name="onsite" value="yes" required> Yes</label>
<label><input type="radio" name="onsite" value="no"> No</label></fieldset>
<p><label><input type="checkbox" name="consent" required> I agree to the privacy policy</label></p>
<button type="submit">Submit application</button></form>'''
        if v.get("start"):
            form = form.replace(f'<option>{html.escape(v["start"])}</option>', f'<option selected>{html.escape(v["start"])}</option>')
    elif variant == "B":  # aria-label only, placeholder only, wrapped label, aria-labelledby, radiogroup
        form = f'''<form method="post" action="{action}">
<p><input name="full_name" aria-label="Your full name" required value="{g('full_name')}"></p>
<p><input name="email" type="email" placeholder="Email address" required value="{g('email')}"></p>
<p><label>Mobile number <input name="phone" type="tel" required pattern="[0-9]{{10}}" value="{g('phone')}"></label></p>
<p><span id="col-l">University</span><input name="college" aria-labelledby="col-l" required value="{g('college')}"></p>
<p><label>Year of graduation <input name="grad_year" type="number" required value="{g('grad_year')}"></label></p>
<p><label>Preferred programming language
<select name="lang" required><option value="">--</option><option>Python</option><option>SQL</option><option>R</option></select></label></p>
<div role="radiogroup" aria-labelledby="rg-l"><span id="rg-l">Comfortable with Excel or BI tools?</span>
<label><input type="radio" name="bi" value="yes"> Yes</label> <label><input type="radio" name="bi" value="no"> No</label></div>
<p><label><input type="checkbox" name="consent" required> I consent to being contacted about this application</label></p>
<button>Send application</button></form>'''
    elif variant == "C":  # two steps, Next is type=button (client-side only)
        form = f'''<form method="post" action="{action}" id="mf">
<div id="step1"><h2>Step 1 of 2: About you</h2>
<p><label for="fn">Full name</label><input id="fn" name="full_name" required value="{g('full_name')}"></p>
<p><label for="em">Email address</label><input id="em" name="email" type="email" required value="{g('email')}"></p>
<p><label for="gh">GitHub profile (optional)</label><input id="gh" name="github" type="url" value="{g('github')}"></p>
<button type="button" id="next">Next</button></div>
<div id="step2" hidden><h2>Step 2 of 2: Your skills</h2>
<p><label for="pl">Main language</label><select id="pl" name="lang" required><option value="">--</option><option>Python</option><option>Go</option><option>Java</option></select></p>
<p><label for="yrs">Years of coding experience</label><input id="yrs" name="years" type="number" required value="{g('years')}"></p>
<p><label><input type="checkbox" name="consent" required> I agree to the privacy policy</label></p>
<button type="submit">Apply</button></div></form>
<script>document.getElementById('next').onclick=function(){{var f=document.getElementById('mf');
if(!f.fn.checkValidity()||!f.em.checkValidity()){{f.reportValidity();return;}}
document.getElementById('step1').hidden=true;document.getElementById('step2').hidden=false;}};</script>'''
    elif variant == "D":  # CAPTCHA
        form = f'''<form method="post" action="{action}">
<p><label for="fn">Full name</label><input id="fn" name="full_name" required value="{g('full_name')}"></p>
<p><label for="em">Email address</label><input id="em" name="email" type="email" required value="{g('email')}"></p>
<p><label for="why">Tell us about a voice project you built</label><textarea id="why" name="why">{g('why')}</textarea></p>
<div class="g-recaptcha" data-sitekey="demo-not-real"><label><input type="checkbox" name="captcha_ok" id="rc"> I'm not a robot</label></div>
<button type="submit">Submit application</button></form>'''
    else:  # E: login wall
        return page("Sign in to apply", '<h1>Sign in to apply</h1><p>You need an account to apply for finance roles.</p>'
                    '<form method="post" action="/api/login"><p><label for="le">Email</label><input id="le" name="email" type="email" required></p>'
                    '<p><label for="lp">Password</label><input id="lp" name="password" type="password" required></p>'
                    '<button type="submit">Sign in</button></form>')
    return page(f"Apply: {title}", head + form)


def render_apply_error(slug, form, msgs):
    return apply_form(slug, {k: v[0] for k, v in form.items() if v}, msgs)


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, body, ctype="text/html; charset=utf-8", headers=None):
        b = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        try:
            self.wfile.write(b)
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            pass  # the browser closed the connection (test context torn down)

    def _stream(self, ctype, chunks, headers=None, on_error=None):
        """Send a body piece by piece as it is produced. HTTP/1.0 without Content-Length: the body ends when
        the connection closes, so the browser can read (or play) each piece the moment it arrives."""
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        try:
            for c in chunks:
                self.wfile.write(c.encode() if isinstance(c, str) else c)
                self.wfile.flush()
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            pass  # the visitor moved on (new page, or interrupted the agent)
        except Exception as e:
            if on_error:
                try:
                    self.wfile.write(on_error(e).encode())
                except Exception:
                    pass
        self.close_connection = True

    def _json(self, code, data):
        self._send(code, json.dumps(data), "application/json")

    def _who(self):
        v = self.headers.get("X-Sifra-Visitor", "")[:64]
        return (v, "") if v else ("", self._ip())   # by browser id; the address is counted separately (_ip_turns)

    def _ip(self):
        return self._ip_and_source()[0]

    def _ip_and_source(self):
        """The visitor's address, and which header it came from. Behind Render every request arrives from the
        proxy. Render sits behind Cloudflare, whose CF-Connecting-IP / True-Client-IP carry the visitor's address
        and cannot be set by the visitor through Cloudflare. The last X-Forwarded-For entry is not usable there:
        it is a proxy hop that changes from request to request (found 12 Dec: the demo limit never triggered)."""
        if BEHIND_PROXY:
            for h in ("CF-Connecting-IP", "True-Client-IP"):
                v = (self.headers.get(h) or "").strip()
                if v:
                    return v, h.lower()
            fwd = [x.strip() for x in (self.headers.get("X-Forwarded-For") or "").split(",") if x.strip()]
            if fwd:
                return fwd[0], "x-forwarded-for[0]"
        return self.client_address[0], "socket"

    def _has_key(self):
        return self.headers.get("X-Sifra-Has-Key") == "1" or any(self.headers.get("X-Sifra-Key-" + p, "").strip() for p in voice.PROVIDERS)

    def _demo_state(self, count):
        """Count one turn if asked. Returns (allowed, info)."""
        if not DEMO_TURNS or self._has_key():
            return True, {"ok": True, "unlimited": True, "limit": DEMO_TURNS, "used": 0}
        who, ip = self._who(), self._ip()
        with _demo_lock:
            used = max(_demo.get(who, 0), _ip_turns.get(ip, 0) - 2 * DEMO_TURNS)
            if count:
                if used >= DEMO_TURNS:
                    return False, {"ok": False, "unlimited": False, "limit": DEMO_TURNS, "used": used}
                used += 1
                _demo[who] = used
                _ip_turns[ip] = _ip_turns.get(ip, 0) + 1
            return True, {"ok": True, "unlimited": False, "limit": DEMO_TURNS, "used": used, "by": self._ip_and_source()[1]}

    def _rate_ok(self):
        if not RATE_PER_MIN:
            return True
        now, ip = time.time(), self._ip()
        with _demo_lock:
            recent = [t for t in _rate.get(ip, []) if now - t < 60]
            if len(_rate) > 5000:                      # forget idle addresses so the table can't grow without end
                for k in [k for k, v in _rate.items() if not v or now - v[-1] > 60]:
                    _rate.pop(k, None)
            if len(recent) >= RATE_PER_MIN:
                _rate[ip] = recent
                return False
            recent.append(now); _rate[ip] = recent
            return True

    def _same_origin(self):
        """A browser always sends Origin on a POST from a page. From another website, refuse: the owner's keys and
        quota are for visitors of this site, not for pages elsewhere that call this API. (Scripts can omit the
        header, which is what the rate limit is for.)"""
        o = self.headers.get("Origin")
        if not o or o == "null":
            return True
        host = self.headers.get("X-Forwarded-Host") or self.headers.get("Host") or ""
        return urlparse(o).netloc.lower() == host.lower()

    def _paid_ok(self):
        """Server-paid work (model answers, speech on the owner's keys) is capped per visitor too, so the limit
        holds even if someone calls these endpoints directly instead of going through the page."""
        if not DEMO_TURNS or self._has_key():
            return True
        who = self._who()
        with _demo_lock:
            _paid[who] = _paid.get(who, 0) + 1
            return _paid[who] <= DEMO_TURNS * 6

    def _llm(self, path, raw):
        """AI endpoints. These are the assistant's own calls, not form submissions, so they are not logged."""
        if os.environ.get("SIFRA_NO_LLM"):
            return self._json(503, {"error": "model disabled"})
        if not self._paid_ok():
            return self._json(402, {"error": "demo_limit"})
        turn, t0 = self.headers.get("X-Sifra-Turn", ""), time.time()
        ms = lambda: round((time.time() - t0) * 1000)
        try:
            data = json.loads(raw or "{}")
            # guardrails run here, on the server, so calling the API directly gets the same checks as the page
            said = str(data.get("question") or data.get("utterance") or "")
            # Patterns are instant. The model's label takes a round trip (about 0.6 s on a hosted model), so it runs
            # at the same time as the answer, and nothing from the answer is sent until the label has come back.
            cat, src, gms = guard.check(said, use_model=False)
            pending = None if cat else GUARD_POOL.submit(guard.check, said)
            def verdict():
                nonlocal cat, src, gms, pending
                if pending is not None:
                    cat, src, gms = pending.result(); pending = None
                    trace(turn, "guard", ms=gms, category=cat, source=src, parallel=True)
                return cat
            if cat:
                trace(turn, "guard", ms=gms, category=cat, source=src)
            def declined(c):
                reply = guard.REPLIES[c]
                if path == "/api/llm/answer_stream":
                    return self._stream("application/x-ndjson", iter([json.dumps({"s": reply, "guard": c}) + chr(10)]))
                if path == "/api/llm/intent":
                    return self._json(200, {"intent": "question", "target": "", "valid": True, "guard": c, "reply": reply})
                return self._json(200, {"answer": reply, "guard": c})
            if cat:
                return declined(cat)
            if path == "/api/llm/answer":
                a = llm.answer(str(data.get("question", "")), data.get("pages", []), data.get("history", []))
                if verdict():
                    return declined(cat)
                if llm.flagged(a):                     # the answer model flagged it (the label may have failed)
                    trace(turn, "guard", ms=ms(), category=llm.flagged(a), source="answer")
                    return declined(llm.flagged(a))
                trace(turn, "llm.answer", ms=ms(), ok=True, not_found=a == llm.NOT_FOUND_SPOKEN, **used())
                return self._json(200, {"answer": a})
            if path == "/api/llm/answer_stream":   # one JSON line per sentence, sent as soon as it is written
                gen = llm.answer_stream(str(data.get("question", "")), data.get("pages", []), data.get("history", []))
                try:
                    head = [next(gen)]                 # the first sentence is written while the guard label runs...
                except StopIteration:
                    head = []
                except Exception as e:  # noqa: BLE001 - reported below as a stream error, as before
                    head, gen = [], iter(()) if verdict() else _raise_later(e)
                if verdict():                          # ...and dropped if the label says to decline
                    return declined(cat)
                if head and llm.flagged(head[0]):      # the answer model flagged it (the label may have failed)
                    trace(turn, "guard", ms=ms(), category=llm.flagged(head[0]), source="answer")
                    return declined(llm.flagged(head[0]))
                gen = itertools.chain(head, gen)
                def lines():
                    n, first = 0, None
                    for sent in gen:
                        n += 1
                        first = first or ms()
                        yield json.dumps({"s": sent}) + "\n"
                    trace(turn, "llm.stream", ms=ms(), first_sentence_ms=first, sentences=n, ok=True,
                          not_found=n == 1 and sent == llm.NOT_FOUND_SPOKEN, **used())
                def failed(e):
                    trace(turn, "llm.stream", ms=ms(), ok=False, error=str(e)[:200])
                    return json.dumps({"error": str(e)[:200]}) + "\n"
                return self._stream("application/x-ndjson", lines(), on_error=failed)
            if path == "/api/llm/intent":
                r = llm.intent(str(data.get("utterance", "")), data.get("history", []))
                if verdict():
                    return declined(cat)
                trace(turn, "llm.intent", ms=ms(), ok=True, intent=r["intent"], valid=r.get("valid", True), retried=r.get("retried"), **used())
                return self._json(200, r)
            return self._json(404, {"error": "unknown"})
        except Exception as e:  # the page falls back to its rule-based behaviour
            trace(turn, path.rsplit("/", 1)[-1], ms=ms(), ok=False, error=str(e)[:200])
            return self._json(502, {"error": str(e)[:200]})

    def _voice(self, path, body):
        """Speech endpoints. A visitor's own provider keys arrive in X-Sifra-Key-<provider> headers; they are
        passed to that provider for this one request and never stored or logged (log_message is silenced)."""
        from urllib.parse import unquote
        keys = {p: self.headers.get("X-Sifra-Key-" + p, "").strip() for p in voice.PROVIDERS}
        prefer = self.headers.get("X-Sifra-Prefer", "auto")
        if path == "/api/demo/turn":
            ok, info = self._demo_state(bool(json.loads(body or b"{}").get("count")))
            return self._json(200 if ok else 402, info)
        if not any(keys.values()) and not self._paid_ok():   # owner's keys / server model: capped in the demo
            return self._json(402, {"error": "demo_limit"})
        turn, t0 = self.headers.get("X-Sifra-Turn", ""), time.time()
        ms = lambda: round((time.time() - t0) * 1000)
        own = any(keys.values())
        try:
            if path == "/api/voice/stt":
                text, used, errors = voice.transcribe(body, self.headers.get("Content-Type", ""), unquote(self.headers.get("X-Sifra-Prompt", "")), prefer, keys)
                trace(turn, "stt", ms=ms(), ok=True, provider=used, fell_back_from=list(errors) or None,
                      audio_kb=round(len(body) / 1024, 1), empty=not text, visitor_key=own)
                ctype = (self.headers.get("Content-Type", "") or "").split(";")[0]
                session_line({"visitor": self.headers.get("X-Sifra-Visitor", "")[:64], "turn": turn, "who": "heard",
                              "text": text, "provider": used, "ms": ms(), "prompt": unquote(self.headers.get("X-Sifra-Prompt", ""))[:200]},
                             audio=body, ext={"audio/wav": "wav", "audio/ogg": "ogg", "audio/mp4": "m4a"}.get(ctype, "webm"))
                return self._json(200, {"text": text, "provider": used, "fell_back_from": errors})
            if path == "/api/voice/tts":
                d = json.loads(body or b"{}")
                audio, ctype, used, errors, cached = voice.speak(str(d.get("text", "")), prefer, keys, cache=not d.get("private"))
                trace(turn, "tts", ms=ms(), ok=True, provider=used, cached=cached, fell_back_from=list(errors) or None,
                      chars=len(str(d.get("text", ""))), visitor_key=own)
                return self._send(200, audio, ctype, {"X-Sifra-Provider": used, "X-Sifra-Fell-Back-From": ",".join(errors),
                                                      "X-Sifra-Cached": "1" if cached else "0", "X-Sifra-Ms": str(ms())})
            return self._json(404, {"error": "unknown"})
        except Exception as e:  # the page falls back to the browser's own speech
            trace(turn, path.rsplit("/", 1)[-1], ms=ms(), ok=False, error=str(e)[:300], visitor_key=own)
            return self._json(502, {"error": str(e)[:400]})

    def do_GET(self):
        p = urlparse(self.path).path
        if p == "/api/guard":   # the page runs the same patterns on requests it routes by its own rules
            return self._json(200, {"patterns": guard.PATTERNS, "replies": guard.REPLIES})
        if p == "/api/config":
            return self._json(200, pipeline())
        if p == "/api/traces":   # this machine only (or SIFRA_TRACE_API=1): traces are for the site owner, not visitors
            # Behind a proxy (Render) every request arrives from the proxy, often on 127.0.0.1, so the address
            # proves nothing there: refuse unless the owner turned the API on.
            local = self.client_address[0] in ("127.0.0.1", "::1") and not BEHIND_PROXY
            if not local and not os.environ.get("SIFRA_TRACE_API"):
                return self._json(403, {"error": "traces are only served to this machine"})
            n = int((parse_qs(urlparse(self.path).query).get("n") or ["200"])[0])
            lines = TRACES.read_text(encoding="utf-8").splitlines()[-n:] if TRACES.exists() else []
            return self._json(200, [json.loads(x) for x in lines])
        if p == "/api/voice/status":
            return self._json(200, voice.status() if not os.environ.get("SIFRA_NO_VOICE") else {"stt": False, "tts": "browser"})
        if p == "/api/llm/status":
            on = not os.environ.get("SIFRA_NO_LLM") and llm.available()
            return self._json(200, {"ok": bool(on), "model": models.describe()})
        if p.startswith("/careers/") and p.endswith(".html"):
            slug = p[len("/careers/"):-5]
            if slug in ROLES:
                return self._send(200, role_page(slug))
        if p.startswith("/apply/"):
            slug = p[len("/apply/"):]
            if slug in ROLES:
                return self._send(200, apply_form(slug))
        if p.startswith("/agent/"):
            f = (AGENT / p[len("/agent/"):]).resolve()
            if AGENT.resolve() in f.parents and f.is_file():   # "/agent/../server.py" must not leave the folder
                return self._send(200, f.read_bytes(), "application/javascript; charset=utf-8")
            return self._send(404, "nf")
        if p == "/":
            p = "/index.html"
        f = (SITE / p.lstrip("/")).resolve()
        if SITE.resolve() in f.parents and f.is_file():
            ctype = "text/css" if f.suffix == ".css" else "text/html; charset=utf-8"
            text = f.read_text(encoding="utf-8")
            if f.suffix == ".html":
                text = text.replace("<!--NAV-->", NAV).replace("<!--FOOT-->", FOOT).replace("<!--AGENT-->", AGENT_TAG)
            return self._send(200, text, ctype)
        return self._send(404, page("Not found", "<h1>Not found</h1>"))

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(n)
        p0 = urlparse(self.path).path
        if p0.startswith(("/api/voice/", "/api/llm/", "/api/demo/", "/api/session", "/api/trace")) and not self._same_origin():
            return self._json(403, {"error": "cross_origin"})
        if p0.startswith(("/api/voice/", "/api/llm/")) and not self._rate_ok():
            return self._json(429, {"error": "rate_limited", "retry_after_s": 60})
        if p0.startswith(("/api/voice/", "/api/demo/")):
            return self._voice(p0, body)
        raw = body.decode("utf-8", "replace")
        if urlparse(self.path).path == "/api/session":   # a line of the conversation, for debugging (see RECORD)
            try:
                d = json.loads(raw or "{}")
                session_line({k: str(d.get(k, ""))[:2000] for k in ("visitor", "turn", "who", "text", "path", "field")})
            except Exception:
                pass
            return self._json(200, {"ok": RECORD})
        if urlparse(self.path).path == "/api/trace":
            try:
                d = json.loads(raw or "{}")
                stages = [{k: v for k, v in st.items() if k in TRACE_FIELDS} for st in d.get("stages", [])[:60] if isinstance(st, dict)]
                trace(str(d.get("turn", "")), "turn", source="page", stages=stages,
                      **{k: d.get(k) for k in ("kind", "route", "intent", "ms", "first_sound_ms", "barge_in", "outcome") if k in d})
            except Exception:
                pass
            return self._json(200, {"ok": True})
        if urlparse(self.path).path.startswith("/api/llm/"):
            return self._llm(urlparse(self.path).path, raw)
        ctype = self.headers.get("Content-Type", "")
        if "multipart" in ctype:
            form = {}
            for part in raw.split("Content-Disposition: form-data; name=\"")[1:]:
                name = part.split('"', 1)[0]
                body = part.split("\r\n\r\n", 1)[1].rsplit("\r\n--", 1)[0] if "\r\n\r\n" in part else ""
                if 'filename="' in part.split("\r\n\r\n", 1)[0]:
                    fn = part.split('filename="', 1)[1].split('"', 1)[0]
                    body = f"<file:{fn}>" if fn else ""
                form[name] = [body]
        else:
            form = parse_qs(raw, keep_blank_values=True)
        p = urlparse(self.path).path
        flat = {k: v[0] for k, v in form.items()}
        rec = {"t": time.time(), "path": p, "fields": flat}
        LOG.parent.mkdir(parents=True, exist_ok=True)

        if p.startswith("/api/apply/"):
            slug = p[len("/api/apply/"):]
            errs = []
            if "grad_year" in flat:
                try:
                    if not 2024 <= int(flat["grad_year"]) <= 2030:
                        errs.append("Graduation year must be between 2024 and 2030.")
                except ValueError:
                    errs.append("Graduation year must be a number.")
            if ROLES.get(slug, ("",) * 4)[3] == "D" and flat.get("captcha_ok") != "on":
                errs.append("Please confirm you are not a robot.")
            rec["accepted"] = not errs
            rec["errors"] = errs
            LOG.open("a", encoding="utf-8").write(json.dumps(rec) + "\n")
            if errs:
                return self._send(422, render_apply_error(slug, form, errs))
            return self._send(200, page("Application received", '<h1>Thank you</h1><p role="status">Application received. '
                                        'We will be in touch within two weeks.</p>'))
        if p == "/api/wild2" and flat.get("agree") != "on":
            rec["accepted"] = False
            LOG.open("a", encoding="utf-8").write(json.dumps(rec) + "\n")
            return self._send(422, page("Error", '<div role="alert" class="error">You must accept the terms.</div>'))
        rec["accepted"] = True
        LOG.open("a", encoding="utf-8").write(json.dumps(rec) + "\n")
        msg = {"/api/contact": "Message sent. Thank you for contacting us.",
               "/api/order": "Order placed. Your confirmation number is BW-1001.",
               "/api/login": "Signed in."}.get(p, "Received.")
        return self._send(200, page("Done", f'<h1>Thank you</h1><p role="status">{msg}</p>'))


if __name__ == "__main__":
    # Locally: 127.0.0.1:8765 (or the port given). On a host such as Render, PORT is set and the server
    # must listen on all interfaces so the platform's proxy can reach it.
    port = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get("PORT", "8765"))
    host = os.environ.get("SIFRA_HOST") or ("0.0.0.0" if os.environ.get("PORT") else "127.0.0.1")
    if not os.environ.get("SIFRA_NO_VOICE"):
        voice.warm()
    print(f"Sifra listening on http://{host}:{port}", flush=True)
    ThreadingHTTPServer((host, port), H).serve_forever()
