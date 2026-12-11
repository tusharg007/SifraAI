"""Speech for the Sifra agent: hearing (speech to text) and speaking (text to speech), with fallbacks.

Speaking:  ElevenLabs Flash v2.5 -> Deepgram Aura-2 -> Sarvam Bulbul v3 -> (the page uses the browser's voice)
Hearing:   faster-whisper on this machine -> Deepgram Nova-3 -> (the page uses the browser's recogniser)

Keys come from two places:
  * this server's own settings: environment variables, or KEY=value lines in a .env file next to this one
    (ELEVENLABS_API_KEY, DEEPGRAM_API_KEY, SARVAM_API_KEY). The .env file is never committed.
  * a visitor's own keys, typed into the Sifra panel. The page sends them with each speech request; this
    server passes them to the provider and does not store or log them. A visitor key wins over a server key.
Other settings: ELEVENLABS_VOICE_ID, DEEPGRAM_VOICE, SARVAM_SPEAKER, SIFRA_STT_MODEL (faster-whisper model).

Swapping components: every provider is one function with the same signature, registered in TTS or STT below.
SIFRA_TTS_ORDER and SIFRA_STT_ORDER (comma lists) choose which ones run and in what order, e.g.
SIFRA_TTS_ORDER=sarvam,elevenlabs   or   SIFRA_STT_ORDER=deepgram,whisper. Adding a provider = one function + one entry.
"""
import base64
import glob
import hashlib
import io
import json
import os
import site
import threading
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).parent
CACHE = Path(os.environ.get("SIFRA_TTS_CACHE") or ROOT / "results" / "tts_cache")


def _load_env():
    f = ROOT / ".env"
    if f.exists():
        for line in f.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.strip().startswith("#"):
                k, v = line.split("=", 1)
                if v.strip():
                    os.environ.setdefault(k.strip(), v.strip().strip('"'))


_load_env()
PROVIDERS = ["elevenlabs", "deepgram", "sarvam"]        # providers a key can be given for (speaking; Deepgram also hears)
ENV_KEYS = {"elevenlabs": "ELEVENLABS_API_KEY", "deepgram": "DEEPGRAM_API_KEY", "sarvam": "SARVAM_API_KEY"}
VOICES = {
    "elevenlabs": os.environ.get("ELEVENLABS_VOICE_ID") or "EXAVITQu4vr4xnSDxMaL",   # "Sarah", a built-in voice the free plan allows
    "deepgram": os.environ.get("DEEPGRAM_VOICE") or "aura-2-asteria-en",
    "sarvam": os.environ.get("SARVAM_SPEAKER") or "priya",                            # Indian English
}
MODELS = {"elevenlabs": "eleven_flash_v2_5", "deepgram": "aura-2", "sarvam": "bulbul:v3"}
STT_MODEL = os.environ.get("SIFRA_STT_MODEL", "small.en")
TIMEOUT = 20


def server_key(provider):
    return os.environ.get(ENV_KEYS[provider], "")


def keys_for(client_keys):
    """A visitor who brings any key uses only their own keys (so a made-up key can't unlock the owner's);
    otherwise this server's keys."""
    if any((client_keys or {}).values()):
        return {p: (client_keys or {}).get(p) or "" for p in PROVIDERS}
    return {p: server_key(p) for p in PROVIDERS}


class ProviderError(Exception):
    pass


def _post(url, data, headers):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, data=data, headers=headers, method="POST"), timeout=TIMEOUT) as r:
            return r.read()
    except urllib.error.HTTPError as e:
        # pass on the provider's own reason (quota used up, bad key...) but never the request headers
        try:
            d = json.loads(e.read() or b"{}")
            msg = (d.get("detail") or {}).get("message") if isinstance(d.get("detail"), dict) else d.get("detail") or d.get("err_msg") or d.get("error") or d.get("message")
            if isinstance(msg, dict):
                msg = msg.get("message")
        except Exception:
            msg = None
        raise ProviderError(f"HTTP {e.code}: {str(msg or e.reason)[:160]}")
    except Exception as e:
        raise ProviderError(str(e)[:160])


# ---------------- speaking ----------------

def _tts_elevenlabs(text, key):
    return _post(f"https://api.elevenlabs.io/v1/text-to-speech/{VOICES['elevenlabs']}?output_format=mp3_44100_64",
                 json.dumps({"text": text, "model_id": MODELS["elevenlabs"]}).encode(),
                 {"xi-api-key": key, "Content-Type": "application/json", "Accept": "audio/mpeg"}), "audio/mpeg"


def _tts_deepgram(text, key):
    return _post(f"https://api.deepgram.com/v1/speak?model={VOICES['deepgram']}",
                 json.dumps({"text": text}).encode(),
                 {"Authorization": "Token " + key, "Content-Type": "application/json"}), "audio/mpeg"


def _tts_sarvam(text, key):
    out = json.loads(_post("https://api.sarvam.ai/text-to-speech",
                           json.dumps({"text": text, "language_code": "en-IN", "model": MODELS["sarvam"],
                                       "speaker": VOICES["sarvam"]}).encode(),
                           {"api-subscription-key": key, "Content-Type": "application/json"}))
    return base64.b64decode("".join(out["audios"])), "audio/wav"


TTS = {"elevenlabs": _tts_elevenlabs, "deepgram": _tts_deepgram, "sarvam": _tts_sarvam}   # name -> fn(text, key) -> (audio, content type)


def _order(env, registry, default, prefer="auto"):
    """Fallback order: SIFRA_*_ORDER if set (unknown names ignored), else the default; a visitor's preferred
    provider goes first."""
    names = [n.strip() for n in os.environ.get(env, "").split(",") if n.strip() in registry] or default
    return names if prefer not in names else [prefer] + [n for n in names if n != prefer]


def tts_order(prefer="auto"):
    return _order("SIFRA_TTS_ORDER", TTS, PROVIDERS, prefer)


def speak(text, prefer="auto", client_keys=None, cache=True):
    """Return (audio bytes, content type, provider used, errors of providers tried before it, served from cache).
    Raises ProviderError listing every failure if no provider worked; the page then uses the browser voice.
    cache=False (a read-back of the visitor's form answers) never writes the sentence's audio to disk."""
    text = text[:1000]
    keys = keys_for(client_keys)
    errors = {}
    for p in tts_order(prefer):
        if not keys.get(p):
            continue
        f = CACHE / (hashlib.sha1(f"{p}|{VOICES[p]}|{MODELS[p]}|{text}".encode()).hexdigest()[:16] + (".wav" if p == "sarvam" else ".mp3"))
        if f.exists():  # repeated sentences cost nothing
            return f.read_bytes(), "audio/wav" if p == "sarvam" else "audio/mpeg", p, errors, True
        try:
            audio, ctype = TTS[p](text, keys[p])
            if cache:
                CACHE.mkdir(parents=True, exist_ok=True)
                f.write_bytes(audio)
            return audio, ctype, p, errors, False
        except Exception as e:
            errors[p] = str(e)[:200]
    raise ProviderError(json.dumps(errors) if errors else "no speaking provider has a key")


# ---------------- hearing ----------------

# CUDA libraries installed with pip live in site-packages/nvidia/*/bin; Windows only finds them on PATH
for _p in [p for s in site.getsitepackages() for p in glob.glob(s + "/nvidia/*/bin")]:
    os.environ["PATH"] = _p + os.pathsep + os.environ["PATH"]

_stt = None
_stt_lock = threading.Lock()
_stt_device = None
_stt_error = None


def whisper_installed():
    try:
        import faster_whisper  # noqa: F401
        return not os.environ.get("SIFRA_NO_WHISPER")
    except ImportError:
        return False


def _silence():
    import wave
    out = io.BytesIO()
    w = wave.open(out, "wb")
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
    w.writeframes(b"\x00\x00" * 8000)
    w.close()
    return out.getvalue()


def _model():
    global _stt, _stt_device, _stt_error
    with _stt_lock:
        if _stt is None:
            from faster_whisper import WhisperModel
            try:
                m = WhisperModel(STT_MODEL, device="cuda", compute_type="int8_float16")
                list(m.transcribe(io.BytesIO(_silence()), language="en")[0])  # fails here if CUDA libraries are missing
                _stt, _stt_device = m, "gpu"
            except Exception:
                _stt, _stt_device = WhisperModel(STT_MODEL, device="cpu", compute_type="int8"), "cpu"
        return _stt


def warm():
    """Load the speech model in the background so the first spoken turn is not slow."""
    def go():
        global _stt_error
        try:
            _model()
        except Exception as e:
            _stt_error = str(e)[:200]
    if whisper_installed():
        threading.Thread(target=go, daemon=True).start()


NOISE = {"", "you", "thank you", "thanks for watching", "bye"}   # Whisper sometimes "hears" these in silence


def _stt_whisper(audio, ctype, prompt, key=None):
    m = _model()
    with _stt_lock:
        segs, _ = m.transcribe(io.BytesIO(audio), language="en", beam_size=1, vad_filter=True,
                               without_timestamps=True, initial_prompt=prompt[:200] or None)
        return " ".join(s.text.strip() for s in segs).strip()


def _stt_deepgram(audio, ctype, prompt, key):
    out = json.loads(_post("https://api.deepgram.com/v1/listen?model=nova-3&language=en-IN&smart_format=true",
                           audio, {"Authorization": "Token " + key, "Content-Type": ctype or "audio/webm"}))
    return out["results"]["channels"][0]["alternatives"][0]["transcript"].strip()


GROQ_STT_MODEL = os.environ.get("SIFRA_GROQ_STT_MODEL", "whisper-large-v3-turbo")


def _stt_groq(audio, ctype, prompt, key=None):
    """Whisper hosted by Groq (free tier). Used where there is no GPU, e.g. on Render. Uses the server's
    GROQ_API_KEY, the same key the answering models use, so a hosted deploy needs no extra hearing key."""
    key = os.environ.get("GROQ_API_KEY", "")
    if not key:
        raise ProviderError("no GROQ_API_KEY")
    ext = {"audio/wav": "wav", "audio/x-wav": "wav", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/mpeg": "mp3"}.get((ctype or "").split(";")[0], "webm")
    b = "----sifra" + hashlib.md5(audio[:64] + str(len(audio)).encode()).hexdigest()
    parts = [("model", GROQ_STT_MODEL), ("language", "en"), ("response_format", "json"), ("temperature", "0")]
    if prompt:
        parts.append(("prompt", prompt[:200]))
    crlf = "\r\n"
    body = b"".join(f'--{b}{crlf}Content-Disposition: form-data; name="{k}"{crlf}{crlf}{v}{crlf}'.encode() for k, v in parts)
    body += (f'--{b}{crlf}Content-Disposition: form-data; name="file"; filename="audio.{ext}"{crlf}'
             f'Content-Type: {ctype or "audio/webm"}{crlf}{crlf}').encode() + audio + f"{crlf}--{b}--{crlf}".encode()
    out = json.loads(_post("https://api.groq.com/openai/v1/audio/transcriptions", body,
                           {"Authorization": "Bearer " + key, "Content-Type": "multipart/form-data; boundary=" + b,
                            "User-Agent": "sifra-voice-agent"}))
    return (out.get("text") or "").strip()


STT = {"whisper": _stt_whisper, "groq": _stt_groq, "deepgram": _stt_deepgram}   # name -> fn(audio, content type, prompt, key) -> text
STT_KEY = {"whisper": None, "groq": None, "deepgram": "deepgram"}           # which visitor/server key (if any) each one needs


def groq_stt_ready():
    return bool(os.environ.get("GROQ_API_KEY")) and not os.environ.get("SIFRA_NO_GROQ_STT")


def stt_order(prefer="auto"):
    return _order("SIFRA_STT_ORDER", STT, ["whisper", "groq", "deepgram"], prefer)


def transcribe(audio, ctype="audio/webm", prompt="", prefer="auto", client_keys=None):
    """Return (text, provider used, errors). prompt: the agent's last question, which helps Whisper with
    names, emails and numbers. Raises ProviderError if every option failed; the page then uses the browser."""
    keys = keys_for(client_keys)
    errors = {}
    for p in stt_order(prefer):
        key = keys.get(STT_KEY[p]) if STT_KEY[p] else None
        if (p == "whisper" and not whisper_installed()) or (p == "groq" and not groq_stt_ready()) or (STT_KEY[p] and not key):
            continue
        try:
            text = STT[p](audio, ctype, prompt, key)
            return ("" if text.lower().strip(" .!") in NOISE else text), p, errors
        except Exception as e:
            errors[p] = str(e)[:200]
    raise ProviderError(json.dumps(errors) if errors else "no hearing option available")


def status():
    """What this server can do without any visitor key. Never includes the keys themselves."""
    return {"stt": whisper_installed() or groq_stt_ready() or bool(server_key("deepgram")),
            "whisper": whisper_installed(), "stt_model": STT_MODEL, "stt_device": _stt_device,
            "server_keys": {p: bool(server_key(p)) for p in PROVIDERS},
            "tts": next((p for p in tts_order() if server_key(p)), "browser"),
            "tts_order": tts_order(), "stt_order": stt_order()}


def describe():
    """The pipeline as configured, for the trace view: which component does each stage (no keys)."""
    st = status()
    label = {"whisper": "faster-whisper " + STT_MODEL + (f" ({_stt_device})" if _stt_device else ""),
             "groq": "Groq " + GROQ_STT_MODEL, "deepgram": "Deepgram Nova-3"}
    ready = {"whisper": st["whisper"], "groq": groq_stt_ready(), "deepgram": bool(server_key("deepgram"))}
    stt = [label[n] for n in stt_order() if ready[n]]
    names = {"elevenlabs": "ElevenLabs " + MODELS["elevenlabs"], "deepgram": "Deepgram " + VOICES["deepgram"], "sarvam": "Sarvam " + MODELS["sarvam"]}
    tts = [names[n] for n in tts_order() if server_key(n)]
    return {"stt": stt + ["browser recogniser"], "tts": tts + ["browser voice"]}
