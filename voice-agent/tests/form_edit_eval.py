"""Corrections in the middle of a form, spelled names, and the intro being spoken only once.

Written after a real session (12 Dec): the name was misheard, and "correct my name", said while Sifra was asking
for the email, was checked as an email address ("doesn't look like an email address") twice.

    python tests/form_edit_eval.py          (starts its own server on port 8792)
"""
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import run_eval as E  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

E.PORT = 8792
E.BASE = f"http://127.0.0.1:{E.PORT}"
BAD = re.compile(r"doesn't look like an email|not a valid|didn't catch which option", re.I)


def field(s):
    st = s.page.evaluate("JSON.parse(sessionStorage.getItem('sifra.v1'))")
    a = (st.get("task") or {}).get("awaiting") or {}
    return a.get("key") or a.get("kind")


def answers(s):
    st = s.page.evaluate("JSON.parse(sessionStorage.getItem('sifra.v1'))")
    return (st.get("task") or {}).get("answers") or {}


def to_field(s, want, script):
    """Answer questions from script (field key -> utterance) until Sifra asks for `want`."""
    for _ in range(15):
        k = field(s)
        if k == want:
            return True
        if k not in script:
            return False
        s.say(script[k])
    return False


NAME_BAD = "Tushal Gosh"     # what Whisper might hear
NAME, EMAIL, PHONE = "your full name", "email address", "mobile number"   # fields are keyed by their label
SCRIPT = {NAME: NAME_BAD, EMAIL: "asha dot test at example dot com", PHONE: "9876543210",
          "university": "Test Institute of Technology", "year of graduation": "2027", "preferred programming language": "python",
          "comfortable with excel or bi tools": "yes", "i consent to being contacted about this application": "yes"}


def start(b):
    s = E.Sess(b, "/")
    s.say("apply for the data analyst role")
    return s


def case(name, fn):
    def run(b):
        s = start(b)
        try:
            ok, note = fn(s)
        except Exception as e:
            ok, note = False, "error: " + str(e)[:150]
        s.close()
        return dict(name=name, ok=bool(ok), note=note)
    return run


def c_correct_name_at_email(s):
    """The reported bug, exactly: wrong name, then 'correct my name' while the email is being asked."""
    if not to_field(s, EMAIL, SCRIPT):
        return False, "never reached email"
    r1 = s.say("correct my name")["last"]
    if BAD.search(r1) or field(s) != NAME:
        return False, "1st: " + r1[:120]
    r2 = s.say("T-U-S-H-A-R G-H-O-S-H")["last"]
    a = answers(s)
    ok = a.get(NAME) == "Tushar Ghosh" and field(s) == EMAIL and not BAD.search(r2)
    return ok, f"-> {r1[:70]!r} | spelled -> name={a.get(NAME)!r}, next asks {field(s)}"


def c_wrong_name_phrasing(s):
    if not to_field(s, EMAIL, SCRIPT):
        return False, "never reached email"
    r = s.say("you got my name wrong")["last"]
    return field(s) == NAME and not BAD.search(r), r[:120]


def c_change_name_to(s):
    if not to_field(s, EMAIL, SCRIPT):
        return False, "never reached email"
    r = s.say("change my name to Tushar Ghosh")["last"]
    a = answers(s)
    return a.get(NAME) == "Tushar Ghosh" and field(s) == EMAIL and "changed" in r.lower(), r[:120]


def c_my_name_is_at_phone(s):
    if not to_field(s, PHONE, SCRIPT):
        return False, "never reached phone"
    r = s.say("my name is Tushar Ghosh")["last"]
    a = answers(s)
    return a.get(NAME) == "Tushar Ghosh" and field(s) == PHONE, r[:120]


def c_my_email_is_answer(s):
    """'my email is ...' at the email question is the answer, not a correction."""
    if not to_field(s, EMAIL, SCRIPT):
        return False, "never reached email"
    s.say("my email is asha dot test at example dot com")
    a = answers(s)
    return a.get(EMAIL) == "asha.test@example.com" and field(s) == PHONE, f"email={a.get(EMAIL)!r}, next {field(s)}"


def c_name_is_wrong(s):
    """'my name is wrong' must not set the name to 'Wrong'."""
    if not to_field(s, EMAIL, SCRIPT):
        return False, "never reached email"
    r = s.say("my name is wrong")["last"]
    a = answers(s)
    return field(s) == NAME and a.get(NAME) != "Wrong", r[:120]


def c_change_that(s):
    """'that's wrong, change it' right after answering: fixes the answer just given."""
    if not to_field(s, EMAIL, SCRIPT):
        return False, "never reached email"
    r = s.say("that's wrong, change it")["last"]
    return field(s) == NAME, r[:120]


def c_confirm_then_spell(s):
    """At the read-back: 'change my name', spell it, submit; the site must receive the corrected name."""
    off = E.log_len()
    for _ in range(20):
        k = field(s)
        if k == "confirm":
            break
        if k not in SCRIPT:
            return False, f"stuck at {k}"
        s.say(SCRIPT[k])
    r = s.say("change my name")["last"]
    if field(s) != NAME:
        return False, "read-back edit: " + r[:100]
    hint = "spell" in r.lower()
    s.say("T, U, S, H, A, R, space, G, H, O, S, H")
    for _ in range(4):
        if field(s) == "confirm":
            break
        k = field(s)
        s.say(SCRIPT.get(k, "skip"))
    readback = s.status()["last"]
    s.say("yes, submit it")
    time.sleep(1)
    posts = E.read_posts(off)
    got = posts[-1]["fields"].get("full_name") if posts else None
    return got == "Tushar Ghosh" and hint, f"spelling offered={hint}; read-back has {'Tushar Ghosh' in readback}; submitted name={got!r}"


CASES = [case("reported bug: 'correct my name' at email", c_correct_name_at_email),
         case("'you got my name wrong' at email", c_wrong_name_phrasing),
         case("'change my name to ...' at email", c_change_name_to),
         case("'my name is ...' at phone", c_my_name_is_at_phone),
         case("'my email is ...' is just the answer", c_my_email_is_answer),
         case("'my name is wrong' isn't the name", c_name_is_wrong),
         case("'that's wrong, change it'", c_change_that),
         case("read-back edit + spelled name submitted", c_confirm_then_spell)]

UNSPELL = [("T, U, S, H, A, R, space, G, H, O, S, H", "Tushar Ghosh"), ("T-U-S-H-A-R G-H-O-S-H", "Tushar Ghosh"), ("T U S H A R", "Tushar"), ("T, U, S, H, A, R", "Tushar"),
           ("T-U-S-H-A-R. G-H-O-S-H.", "Tushar Ghosh"), ("Tushar Ghosh", "Tushar Ghosh"), ("A. B.", "A. B."),
           ("Ravi", "Ravi"), ("J-O-H-N, S-M-I-T-H", "John Smith")]


def intro(b, autoplay):
    """Count how often the intro is sent to be spoken: on load, then after turning the mic on."""
    ctx = b.new_context(viewport={"width": 1100, "height": 900}, permissions=["microphone"])
    ctx.add_init_script("Object.defineProperty(navigator, 'webdriver', { get: () => false })")   # tests mute speech; this one needs it
    page = ctx.new_page()
    spoken = []
    page.on("request", lambda r: spoken.append(json.loads(r.post_data or "{}").get("text", "")) if r.url.endswith("/api/voice/tts") else None)
    page.goto(E.BASE + "/")
    page.wait_for_function("window.__sifra")
    time.sleep(4)
    on_load = sum("I'm Sifra" in t for t in spoken)
    page.click(".sf-mic")
    time.sleep(3)
    total = sum("I'm Sifra" in t for t in spoken)
    cue = any("I'm listening" in t for t in spoken)
    heard = page.evaluate("JSON.parse(sessionStorage.getItem('sifra.v1')).greetSpoken")
    ctx.close()
    return on_load, total, cue, heard


def main():
    env = dict(os.environ, SIFRA_SUBMISSIONS=str(E.LOG), SIFRA_RECORD_SESSIONS="0", SIFRA_TRACES=str(E.RES / "form_edit_traces.jsonl"))
    srv = subprocess.Popen([sys.executable, str(E.ROOT / "server.py"), str(E.PORT)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    E.wait_up(E.PORT)
    rows = []
    try:
        with sync_playwright() as p:
            b = p.chromium.launch(channel="chrome", headless=True, args=["--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"])
            for fn in CASES:
                r = fn(b); rows.append(r)
                print(f"{'PASS' if r['ok'] else 'FAIL'}  {r['name']:<44} {r['note'][:150]}")
            s = E.Sess(b, "/")
            for said, want in UNSPELL:
                got = s.page.evaluate("t => window.__sifraTest.unspell(t)", said)
                rows.append(dict(name=f"unspell {said!r}", ok=got == want, note=f"-> {got!r}"))
                print(f"{'PASS' if got == want else 'FAIL'}  unspell {said!r:<30} -> {got!r}")
            s.close()
            on_load, total, cue, heard = intro(b, True)
            ok = on_load == 1 and total == 1 and cue
            rows.append(dict(name="intro once (sound allowed)", ok=ok, note=f"intro sent {on_load}x on load, {total}x after mic on; 'I'm listening' cue={cue}"))
            print(f"{'PASS' if ok else 'FAIL'}  intro once when sound is allowed            on load {on_load}, after mic {total}, cue {cue}, marked heard {heard}")
            b.close()
            b = p.chromium.launch(channel="chrome", headless=True, args=["--autoplay-policy=document-user-activation-required", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"])
            on_load, total, cue, heard = intro(b, False)
            # heard exactly once either way: played on load (then the mic click only says "I'm listening"), or blocked on
            # load and spoken on the mic click instead (no cue then). Headless Chrome may not block at all.
            ok = (total == 1 and cue) or (total == 2 and not cue)
            rows.append(dict(name="intro when autoplay is blocked", ok=ok, note=f"intro sent {total}x, 'I'm listening' cue={cue}"))
            print(f"{'PASS' if ok else 'FAIL'}  intro when autoplay is blocked             intro sent {total}x, cue {cue}")
            b.close()
    finally:
        srv.terminate(); srv.wait()
    print(f"\n{sum(r['ok'] for r in rows)}/{len(rows)} passed")
    (E.RES / "form_edit_eval.json").write_text(json.dumps(rows, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
