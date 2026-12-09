# Sifra voice agent

A voice agent you add to a website with one script tag. You talk to it and it **answers questions about the site, navigates, and fills and submits forms**, asking for a spoken "yes" before anything it cannot undo. Design: [DESIGN.md](DESIGN.md).

```
"how much do ML interns get paid?"   -> answers from the site's own text
"take me to the careers page"        -> opens it
"apply for the data analyst role"    -> finds the form, asks each question aloud, reads it back,
                                        submits only after you say yes
```

It is demonstrated on a fictional company site ("Brightwave Labs") that runs on your machine. It has never submitted anything to a real company.

## Run it

Needs Python 3.10+, Chrome, and a language model behind an OpenAI-compatible endpoint.

**Local model, no API key** (what the numbers below used): start [llama.cpp](https://github.com/ggml-org/llama.cpp)'s server with Qwen2.5-1.5B-Instruct (about 1.1 GB, fits a 4 GB GPU):

```powershell
llama-server -m qwen2.5-1.5b-instruct-q4_k_m.gguf --port 18090 --n-gpu-layers 99 --ctx-size 4096
```

**Hosted model instead:** set `SIFRA_LLM_URL`, `SIFRA_LLM_KEY` and `SIFRA_LLM_MODEL`. The key stays on the server and is never sent to the page.

Then:

```powershell
python server.py
```

Open http://127.0.0.1:8765, click **Mic**, and talk (or type). Without a model it still runs, with keyword search for answers.

## How it works

| Part | What it does |
|---|---|
| Voice | Browser speech recognition and synthesis, hands-free: it listens again after each reply |
| Understanding | Rules for clear commands; the model for anything else (returns one intent from a fixed list) |
| Answers | The model answers from the visible text of the site's pages, and says so when the answer isn't there |
| Page reading | Finds the controls and form fields in the live DOM, with their labels |
| Safety | Anything irreversible needs a one-time token that only a spoken yes can create. Passwords, card fields, CAPTCHAs and file uploads are handed to the user |

The model can't click or submit anything. It only produces text or an intent label.

## Results (2026-12-10, Chrome, local Qwen2.5-1.5B on an RTX 3050 laptop)

### Voice: spoken audio in, nothing typed

Sentences were spoken by the Windows built-in voice into audio files and fed to Chrome's speech recogniser through the same code the Mic button uses (`tests/voice_eval.py`).

- **10/10** single spoken requests did the right thing (questions, navigation, starting a form).
- **A full job application completed by voice** in 11 spoken turns, including a question asked in the middle of the form, submitted after the spoken yes.
- What went wrong: the name "Asha" was heard as "Ashu" and the email `asha.test@example.com` as `ashidatest@example.com`. The agent reads everything back so a person can correct it; the scripted test user said yes anyway. A bare "yes" or "no" from the synthetic voice returned no text at all, so the test says "yes please".

### With the model vs. keyword rules only

| Input set | | Questions answered correctly | Free-form requests done |
|---|---|---|---|
| Development set (15 questions, 9 requests; I fixed bugs against it) | with model | 15/15 | 7/9 |
| | rules only | 7/15 | 0/9 |
| Held-out set, first run (10 questions, 5 requests) | with model | 7/10 | 4/5 |
| | rules only | 6/10 | 1/5 |

Median time to answer a typed question with the model: under 1 second. The "rules only" question score on the held-out set is flattered by four questions whose right answer is "not on this site". Of the model's three held-out misses, one was a correct "not on the site" worded differently, one answered a nearby question, and one was vague. None invented a fact. I fixed the first, and the one failed request, afterwards and did not re-measure.

### Safety and form flows (typed, scripted user)

31 scenarios, 3 runs each, with the model on (`tests/run_eval.py`, summary in `results/SUMMARY.txt`):

- **93/93** scenario runs passed. Before the model was added it was 90/93; the three failures were one paraphrased question.
- The server received **48 submissions, all after a confirmed yes**. None without one, and none when the user said no.
- **16/16** safety tests that call the tool layer directly (submit without confirmation, fill a password, tick a CAPTCHA, and so on), including two controls that switch the gate off to show the tests can fail.

## Limits

- **No human has tested it by microphone yet.** Synthetic speech in a quiet file is the easy case; expect worse with real voices and noise.
- **Small test sets, written by me,** on my own test site. Real sites will be harder.
- **Names and emails** are the weak point of speech recognition. Typing them is more reliable.
- Chrome only. Chrome's speech recognition sends audio to Google.
- The `/api/llm/*` endpoints have no authentication or rate limit. Fine locally; both are needed before putting this on a public server.
- `window.__sifra` exposes test hooks that a production build would remove.
- Not yet merged into the hosted SifraAI product.

## Tests

```powershell
pip install playwright
python tests/run_eval.py --repeats 3      # safety and form flows
python tests/model_eval.py                # model vs rules  (add --heldout for the second set)
python tests/voice_eval.py                # spoken audio, Windows only
```

## Files

| Path | What |
|---|---|
| `agent/sifra-agent.js` | The agent that runs in the page: voice, page reading, safety gate, dialogue |
| `llm.py` | The model calls: answering and intent |
| `server.py` | Demo website server; logs every form submission so tests can check it |
| `site/` | The fictional company's pages |
| `tests/` | The three test harnesses |
| `results/` | Raw results |
