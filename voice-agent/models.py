"""Which model answers: a fast tier and a big tier, each a chain of free providers with fallback.

  fast tier  short, simple requests, plus every quick internal job (guard label, routing label, follow-up rewrite)
  big tier   long or multi-part questions ("compare the ML and data roles and tell me which suits a fresher")

Each tier is an ordered list of provider:model. The first one that works is used; a rate limit (HTTP 429), a server
error or a timeout moves on to the next and rests that one for a while, so a free-tier limit on Groq falls through to
Gemini, then to the local model. Defaults depend on which keys are set:

  GROQ_API_KEY    fast groq:openai/gpt-oss-20b        big groq:openai/gpt-oss-120b
  GEMINI_API_KEY  fast gemini:gemini-flash-lite-latest big gemini:gemini-flash-latest
  (always last)   local:sifra-local (llama.cpp on SIFRA_LOCAL_URL, default http://127.0.0.1:18090/v1)

Override with SIFRA_LLM_FAST / SIFRA_LLM_BIG, e.g. SIFRA_LLM_FAST=gemini:gemini-flash-lite-latest,groq:openai/gpt-oss-20b
The older single-model settings (SIFRA_LLM_URL / _KEY / _MODEL) still work: that model goes first in both tiers.

Model names on free tiers change often (Groq retired its Llama 3.1 8B and 3.3 70B models in 2026). GET /api/config
shows what each tier resolved to, and the trace records which model answered each turn.
"""
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request

_ENV = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env")
if os.path.exists(_ENV):                     # keys may live in .env next to this file; real env variables win
    for _line in open(_ENV, encoding="utf-8"):
        if "=" in _line and not _line.lstrip().startswith("#"):
            _k, _v = _line.split("=", 1)
            if _v.strip():
                os.environ.setdefault(_k.strip(), _v.strip().strip('"'))

PROVIDERS = {
    "groq": {"url": "https://api.groq.com/openai/v1", "key_env": "GROQ_API_KEY"},
    "gemini": {"url": "https://generativelanguage.googleapis.com/v1beta/openai", "key_env": "GEMINI_API_KEY"},
    "local": {"url": os.environ.get("SIFRA_LOCAL_URL", "http://127.0.0.1:18090/v1"), "key_env": None},
}
if os.environ.get("SIFRA_LLM_URL"):
    PROVIDERS["custom"] = {"url": os.environ["SIFRA_LLM_URL"], "key_env": "SIFRA_LLM_KEY"}

DEFAULTS = {
    "fast": [("groq", "openai/gpt-oss-20b"), ("gemini", "gemini-flash-lite-latest")],
    "big": [("groq", "openai/gpt-oss-120b"), ("gemini", "gemini-flash-latest")],
    # Guardrail labels use the fast tier unless SIFRA_LLM_GUARD names a model. Measured 2026-12-11, Groq's safety model
    # (SIFRA_LLM_GUARD=groq:openai/gpt-oss-safeguard-20b) caught the same 17/18 held-out cases as gpt-oss-20b with
    # 0 wrong refusals, but took 1.4 s instead of 0.8 s and its free tier allows 2,000 tokens a minute (about four
    # labels), so it is not the default. Worth switching on with a paid plan or a stricter policy.
    "guard": [],
}


def _key(provider):
    env = PROVIDERS[provider]["key_env"]
    return os.environ.get(env, "").strip() if env else ""


def _parse(spec):
    out = []
    for item in spec.split(","):
        item = item.strip()
        if ":" in item and item.split(":", 1)[0] in PROVIDERS:
            out.append(tuple(item.split(":", 1)))
    return out


def chain(tier):
    """The ordered (provider, model) list for a tier. Hosted providers without a key are left out."""
    spec = os.environ.get(f"SIFRA_LLM_{tier.upper()}")
    links = _parse(spec) if spec else [l for l in DEFAULTS[tier] if _key(l[0])]
    if "custom" in PROVIDERS and not spec:
        links.insert(0, ("custom", os.environ.get("SIFRA_LLM_MODEL", "sifra-local")))
    if ("local", "sifra-local") not in links and not os.environ.get("SIFRA_NO_LOCAL_LLM"):
        links.append(("local", "sifra-local"))         # last resort: the model on this machine, if it is running
    return [l for l in links if l[0] == "local" or _key(l[0]) or PROVIDERS[l[0]]["key_env"] is None]


# ---------------------------------------------------------------- which tier a question goes to

BIG_WORDS = re.compile(
    r"\b(compare|comparison|difference|differences|versus|vs\.?|pros and cons|trade-?offs?|explain|why|walk me through|"
    r"step by step|summari[sz]e|summary|overview|in detail|which (one|role) (should|suits|is better|fits)|recommend|"
    r"should i|better for|suit(s|able)? (me|a)|plan|strategy)\b", re.I)


def pick_tier(question, history=None):
    """Fast for short, single facts ("what are your support hours?"); big when the visitor asks for reasoning:
    a comparison, an explanation, a recommendation, a summary, or several questions at once.
    Length alone is a weak signal (people ramble when they speak), so it only decides with a clear margin."""
    q = (question or "").strip()
    words = len(q.split())
    if BIG_WORDS.search(q):
        return "big", "asks for reasoning"
    if q.count("?") >= 2 or re.search(r"\?.+\b(and|also)\b|\b(and also|as well as)\b|\band (what|where|when|how|who|which|is|are|do|does|can)\b", q, re.I):
        return "big", "several questions"
    if words >= 25:
        return "big", "long request"
    return "fast", "short and simple"


# ---------------------------------------------------------------- calling a chain with fallback

_rest = {}                    # (provider, model) -> time it may be tried again
_rest_lock = threading.Lock()
_local = threading.local()    # what the last call on this thread used, for the trace


def last():
    return getattr(_local, "info", {})


def _resting(link):
    with _rest_lock:
        return _rest.get(link, 0) > time.time()


def _rest_for(link, secs):
    with _rest_lock:
        _rest[link] = time.time() + secs


def _body(provider, model, system, user, max_tokens, schema, stream):
    body = {"model": model, "temperature": 0, "max_tokens": max_tokens,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}
    if stream:
        body["stream"] = True
    if provider == "local":
        body["chat_template_kwargs"] = {"enable_thinking": False}
        if schema:
            body["response_format"] = {"type": "json_object", "schema": schema}   # llama.cpp holds the output to it
    else:
        if schema:
            body["response_format"] = {"type": "json_object"}
        if re.search(r"gpt-oss|gemini-(2\.5|3)|gemini-flash|gemini-pro", model):
            # reasoning models: keep the thinking short (speed), and leave room for it, since it counts against max_tokens
            body["reasoning_effort"] = "low"
            body["max_tokens"] = max_tokens + 400
    return body


def _open(provider, body, timeout):
    p = PROVIDERS[provider]
    headers = {"Content-Type": "application/json", "User-Agent": "sifra-agent-prototype"}
    if _key(provider):
        headers["Authorization"] = f"Bearer {_key(provider)}"
    req = urllib.request.Request(p["url"].rstrip("/") + "/chat/completions", data=json.dumps(body).encode(), headers=headers)
    return urllib.request.urlopen(req, timeout=timeout)


def _rest_after(err):
    """How long to leave a provider alone after this error, and a short reason for the trace."""
    if isinstance(err, urllib.error.HTTPError):
        if err.code == 429:
            try:
                return max(5, min(120, int(err.headers.get("retry-after") or 30))), "rate_limited"
            except ValueError:
                return 30, "rate_limited"
        if err.code in (401, 403):
            return 600, f"http_{err.code}_key"
        if err.code == 400:
            return 300, "http_400_bad_request"   # usually a retired model name: skip it for a while
        return 15, f"http_{err.code}"
    return 15, type(err).__name__


def call(tier, system, user, max_tokens=120, schema=None, stream=False, timeout=30, budget=None):
    """Run one chat request on a tier. Returns the reply text, or, with stream=True, yields pieces as they are written.
    A provider can only be replaced before its first piece has been sent on; after that an error ends the answer.
    budget: total seconds for all attempts together; when it is used up no further provider is tried."""
    # Own tier first, then the other tier's hosted models (each free model has its own rate limit, so a busy fast tier
    # can borrow the big models rather than fail), and the local model last.
    others = {"fast": ["big"], "big": ["fast"], "guard": ["fast", "big"]}[tier]
    order = [l for l in chain(tier) if l[0] != "local"]
    for other in others:
        order += [l for l in chain(other) if l[0] != "local" and l not in order]
    order += [l for l in chain(tier) if l[0] == "local"]
    links = [l for l in order if not _resting(l)] or order
    fell, start = {}, time.time()
    for provider, model in links:
        t0 = time.time()
        if budget and t0 - start >= budget:
            fell["budget"] = f"over {budget}s"
            break
        if budget:
            timeout = max(1, min(timeout, budget - (t0 - start)))
        body = _body(provider, model, system, user, max_tokens, schema, stream)
        try:
            try:
                r = _open(provider, body, timeout)
            except urllib.error.HTTPError as e:
                if e.code == 400 and "reasoning_effort" in body:     # some models don't take the setting: try once without
                    body.pop("reasoning_effort"); body["max_tokens"] = max_tokens
                    r = _open(provider, body, timeout)
                else:
                    raise
            _local.info = {"tier": tier, "provider": provider, "model": model, "fell_back_from": dict(fell),
                           "connect_ms": int((time.time() - t0) * 1000)}
            if not stream:
                with r:
                    out = json.loads(r.read())
                _local.info["prompt_tokens"] = (out.get("usage") or {}).get("prompt_tokens")
                return (out["choices"][0]["message"].get("content") or "").strip()
            return _pieces(r)
        except Exception as e:  # noqa: BLE001 - any failure moves on to the next provider
            secs, why = _rest_after(e)
            _rest_for((provider, model), secs)
            fell[f"{provider}:{model}"] = why
    raise RuntimeError(f"every model in the {tier} tier failed: {fell}")


def _pieces(r):
    with r:
        for raw in r:
            line = raw.decode("utf-8", "replace").strip()
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                break
            try:
                piece = json.loads(data)["choices"][0].get("delta", {}).get("content") or ""
            except (ValueError, KeyError, IndexError):
                continue
            if piece:
                yield piece


def describe():
    """For /api/config: what each tier resolves to right now (no keys, just names)."""
    return {t: [f"{p}:{m}" + (" (resting)" if _resting((p, m)) else "") for p, m in chain(t)] for t in ("fast", "big", "guard")}


def available():
    """True if at least one model can be reached (a hosted key is set, or the local server answers)."""
    if any(p != "local" for t in ("fast", "big", "guard") for p, _ in chain(t)):
        return True
    try:
        with urllib.request.urlopen(PROVIDERS["local"]["url"].rstrip("/") + "/models", timeout=3) as r:
            return r.status == 200
    except Exception:
        return False
