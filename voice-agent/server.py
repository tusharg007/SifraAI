"""Local test server for the Sifra agent prototype.

Serves a fictional company site ("Brightwave Labs") and records every POST in a
JSON-lines file so the test harness can check ground truth: what was actually
submitted, and whether anything was submitted that should not have been.

Nothing here talks to a real company. Run:  python server.py [port]
Env: SIFRA_SUBMISSIONS = path of the JSON-lines log (default results/submissions.jsonl)
"""
import html
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import llm

ROOT = Path(__file__).parent
SITE = ROOT / "site"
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
AGENT_TAG = ('<script src="/agent/sifra-agent.js" data-site-name="Brightwave Labs" '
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

    def _send(self, code, body, ctype="text/html; charset=utf-8"):
        b = body.encode() if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        try:
            self.wfile.write(b)
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            pass  # the browser closed the connection (test context torn down)

    def _json(self, code, data):
        self._send(code, json.dumps(data), "application/json")

    def _llm(self, path, raw):
        """AI endpoints. These are the assistant's own calls, not form submissions, so they are not logged."""
        if os.environ.get("SIFRA_NO_LLM"):
            return self._json(503, {"error": "model disabled"})
        try:
            data = json.loads(raw or "{}")
            if path == "/api/llm/answer":
                return self._json(200, {"answer": llm.answer(str(data.get("question", "")), data.get("pages", []))})
            if path == "/api/llm/intent":
                return self._json(200, llm.intent(str(data.get("utterance", ""))))
            return self._json(404, {"error": "unknown"})
        except Exception as e:  # the page falls back to its rule-based behaviour
            return self._json(502, {"error": str(e)[:200]})

    def do_GET(self):
        p = urlparse(self.path).path
        if p == "/api/llm/status":
            on = not os.environ.get("SIFRA_NO_LLM") and llm.available()
            return self._json(200, {"ok": bool(on), "model": llm.MODEL})
        if p.startswith("/careers/") and p.endswith(".html"):
            slug = p[len("/careers/"):-5]
            if slug in ROLES:
                return self._send(200, role_page(slug))
        if p.startswith("/apply/"):
            slug = p[len("/apply/"):]
            if slug in ROLES:
                return self._send(200, apply_form(slug))
        if p.startswith("/agent/"):
            f = AGENT / p[len("/agent/"):]
            if f.is_file():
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
        raw = self.rfile.read(n).decode("utf-8", "replace")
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
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
