/*
 * Sifra agent prototype: a voice-first, in-page agent that can answer, navigate and ACT.
 *
 * Layers (all in this file so it can be dropped in with one <script> tag, like today's widget):
 *   1. observe()  - turns the live DOM into a compact, id-tagged list of links / form fields / buttons
 *   2. policy     - classifies every control (safe / irreversible / blocked / handoff) from the DOM alone
 *   3. tools      - the only way anything touches the page; every call goes through the policy gate
 *   4. gate       - irreversible clicks need a single-use token bound to the exact form state the user heard
 *   5. planner    - RULE-BASED dialogue manager in this prototype (no LLM). It calls the same tools an
 *                   LLM function-calling planner would, so the safety layers do not depend on the planner.
 *   6. voice      - hearing: faster-whisper on the local server (browser recogniser as fallback);
 *                   speaking: ElevenLabs Flash v2.5 through the server (Indian English browser voice as fallback);
 *                   plus a text box. Tests inject transcripts through hear() or feed audio through listen(track).
 *
 * Task state lives in sessionStorage so a task survives page navigations (Careers -> role -> form).
 */
(function () {
  'use strict';
  if (window.__sifra) return;

  const script = document.currentScript;
  const CFG = {
    gate: true,                       // test-only switch: false = negative control for the evaluation
    tts: !navigator.webdriver && !script?.hasAttribute('data-mute'),
    lang: 'en-IN',
    siteName: script?.dataset.siteName || document.title,
    pages: safeJson(script?.dataset.pages, []),   // same "name/path/keywords" idea as the current SifraAI builder
    roleLinkPattern: /\/careers\/[^/]+/,
    maxHops: 8,
    tokenTtlMs: 60000,
    listenTimeoutMs: 15000,
    endSilenceMs: 1500,                // stop recording after this much quiet once someone has spoken
    minSpeechMs: 150,                 // this much sound counts as speech. Was 400 ms, which dropped short answers:
                                      // "no" is ~250 ms and "yes" ~450 ms, so 9 of 15 identical "yes" clips were lost.
                                      // A cough that gets through costs one transcription, which comes back empty.
    noSpeechMs: 8000,                 // nobody spoke: end the turn and listen again
    bargeIn: true,                    // the visitor can talk over Sifra to interrupt it
    bargeCalibrateMs: 500,            // first moments of each answer: learn how loud Sifra's own voice is in the mic
    bargeEchoRatio: 2.5,              // an interruption must be this much louder than that echo...
    bargeMinLevel: 0.04,              // ...and at least this loud
    bargeFrames: 6,                   // ...for this many 50 ms frames (~300 ms), so a cough doesn't count
    navWaitMs: 6000,                  // longest wait for a sentence to finish before opening another page
  };
  function safeJson(s, d) { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } }

  /* ---------- tiny utilities ---------- */
  const STOP = new Set('a an the of to for in on at is are be my me i you your please can could would do does what which who where when how it this that and or with about page section'.split(' '));
  const norm = s => (s || '').toLowerCase().replace(/[^a-z0-9@.\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const stem = w => w.length > 3 ? w.replace(/(ing|es|s)$/, '') : w;
  const GROUPS = [['careers', 'jobs', 'openings', 'hiring', 'vacancies'], ['contact', 'reach', 'support', 'touch'], ['about', 'company'], ['order', 'checkout', 'cart', 'buy', 'purchase'], ['demo', 'book', 'booking'], ['account', 'settings', 'profile'], ['engineer', 'developer']].map(g => g.map(w => w.length > 3 ? w.replace(/(ing|es|s)$/, '') : w));
  const grp = w => GROUPS.findIndex(g => g.includes(w));
  const same = (a, b) => a === b || (grp(a) >= 0 && grp(a) === grp(b));
  const abbrev = s => s.replace(/\bmachine learning\b/g, 'ml').replace(/\bartificial intelligence\b/g, 'ai');   // people say it in full, job titles shorten it
  const toks = s => abbrev(norm(s)).split(' ').filter(w => w && !STOP.has(w)).map(stem);
  function overlap(q, t) {
    const qs = new Set(toks(q)), ts = new Set(toks(t));
    if (!qs.size) return 0;
    let hit = 0;
    qs.forEach(w => { if ([...ts].some(x => same(w, x))) hit++; });
    return hit / qs.size;
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const now = () => performance.now();
  function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(16); }

  /* ---------- persisted state ---------- */
  const KEY = 'sifra.v1';
  let S = (() => { try { return JSON.parse(sessionStorage.getItem(KEY)) || null; } catch (e) { return null; } })() || { task: null, log: [], actions: [], metrics: [], seq: 0, open: true };
  const save = () => { try { sessionStorage.setItem(KEY, JSON.stringify(S)); } catch (e) { /* storage blocked: agent still works within the page */ } };

  /* ---------- observability: one trace per turn ----------
     A turn runs from the visitor finishing speaking (or pressing Send) to the end of Sifra's spoken reply. It gets an
     id that rides on every server call (X-Sifra-Turn), so page and server records join up, and a list of stages:
     listening, hearing, routing, model, voice, tools, first sound, interruptions, with timings, providers and
     fallbacks. No words are kept: what the visitor said or typed never goes into a trace. Shown in the Trace tab;
     sent to the server's results/traces.jsonl when the turn ends. Survives page changes (sessionStorage). */
  let turn = S.turnRec || null;
  const tnow = () => Date.now();
  function startTurn(kind, t0) {
    if (turn && !turn.ended) endTurn('superseded');
    turn = { turn: Math.random().toString(36).slice(2, 10), kind, t0: t0 || tnow(), stages: [] }; S.turnRec = turn; save();
    return turn;
  }
  function stage(name, fields, tr) {
    tr = tr || turn; if (!tr || tr.ended) return;
    const st = { stage: name, at: tnow() - tr.t0 };
    Object.entries(fields || {}).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') st[k] = v; });
    tr.stages.push(st);
    if (name === 'route') { tr.route = st.source; tr.intent = st.intent; }
    if (tr === turn) S.turnRec = turn;
    save(); renderTrace();
  }
  function endTurn(outcome, tr) {
    tr = tr || turn; if (!tr || tr.ended) return;
    tr.ended = true; tr.outcome = outcome || 'done'; tr.ms = tnow() - tr.t0;
    S.traces = (S.traces || []).concat([tr]).slice(-30); if (tr === turn) S.turnRec = null; save(); renderTrace();
    try {
      realFetch('/api/trace', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ turn: tr.turn, kind: tr.kind, ms: tr.ms, first_sound_ms: tr.first_sound_ms, route: tr.route, intent: tr.intent, barge_in: tr.barge_in, outcome: tr.outcome, stages: tr.stages }) }).catch(() => { });
    } catch (e) { /* tracing must never break the agent */ }
  }
  const turnHeader = tr => { tr = tr || turn; return tr && !tr.ended ? { 'X-Sifra-Turn': tr.turn } : {}; };

  /* ---------- speaking / UI ---------- */
  let ui = null;
  let speaking = 0;
  function say(text, opts) {
    S.log.push({ who: 'agent', text, t: Date.now(), form: !!S.task }); S.seq++; save();
    renderLog(); record('agent', text);
    speakAloud(text, Object.assign({ private: !!S.task }, opts));   // during a form the sentence may hold the visitor's details: never cached
  }
  /* the next sentence of a streamed answer: joins the same chat bubble and is spoken as soon as it arrives */
  function sayMore(text) {
    const m = S.log[S.log.length - 1];
    if (!m || m.who !== 'agent') return say(text);
    m.text += ' ' + text; S.seq++; save();
    renderLog(); record('agent', text);
    speakAloud(text, { private: !!S.task });
  }
  /* What the server offers without a visitor key: {stt: bool, tts: first provider with a server key, or 'browser'} */
  let voiceInfo = null, sttBroken = false, sttFails = 0, lastVoice = '';
  async function voiceStatus() {
    if (!voiceInfo) { try { voiceInfo = await (await realFetch('/api/voice/status')).json(); } catch (e) { voiceInfo = { stt: false, tts: 'browser' }; } showCredit(); }
    return voiceInfo;
  }
  /* A visitor's own provider keys (so they can test without the site owner's limits). Kept in this browser only:
     sessionStorage by default, localStorage if they tick "remember". Sent only with speech requests. */
  const VKEY = 'sifra.voice';
  const PROVIDER_NAMES = { elevenlabs: 'ElevenLabs', deepgram: 'Deepgram', sarvam: 'Sarvam' };
  let prefs = (() => { try { return JSON.parse(localStorage.getItem(VKEY) || sessionStorage.getItem(VKEY)) || null; } catch (e) { return null; } })() || { tts: 'auto', stt: 'auto', keys: {}, remember: false };
  function savePrefs() {
    try { localStorage.removeItem(VKEY); sessionStorage.removeItem(VKEY); (prefs.remember ? localStorage : sessionStorage).setItem(VKEY, JSON.stringify(prefs)); } catch (e) { /* storage blocked */ }
    sttBroken = false;
  }
  const visitorId = () => { try { let v = localStorage.getItem('sifra.visitor'); if (!v) { v = Math.random().toString(36).slice(2) + Date.now().toString(36); localStorage.setItem('sifra.visitor', v); } return v; } catch (e) { return 'anon'; } };
  const anyKey = () => Object.values(prefs.keys || {}).some(Boolean);
  function voiceHeaders(extra) {
    const h = Object.assign({ 'X-Sifra-Prefer': '', 'X-Sifra-Visitor': visitorId() }, extra || {});
    Object.entries(prefs.keys || {}).forEach(([p, k]) => { if (k) h['X-Sifra-Key-' + p] = k; });
    return h;
  }
  const ttsServer = v => prefs.tts !== 'browser' && (v.tts !== 'browser' || anyKey());
  const sttServer = v => prefs.stt !== 'browser' && !sttBroken && (v.stt || !!(prefs.keys || {}).deepgram);

  let speakQ = Promise.resolve(), speakGen = 0, audioEl = null;
  function speakAloud(text, opts) {
    if (!CFG.tts) return;
    if (rec && rec.bargeIn) return;                     // the visitor is talking over Sifra: don't talk back over them
    speaking++; stopListening(); setMic();              // the normal listening turn would hear Sifra's own voice...
    startBargeWatch();                                  // ...but a clearly louder voice still interrupts (see below)
    const gen = speakGen, tr = turn, t0 = tnow();
    // start fetching the audio now, so the next sentence is ready while this one plays
    const audio = voiceStatus().then(v => !ttsServer(v) ? null :
      realFetch('/api/voice/tts', { method: 'POST', headers: voiceHeaders(Object.assign({ 'Content-Type': 'application/json', 'X-Sifra-Prefer': prefs.tts }, turnHeader(tr))), body: JSON.stringify({ text, private: !!(opts && opts.private) }) })
        .then(r => {
          if (!r.ok) { stage('tts', { ok: false, ms: tnow() - t0, error: 'HTTP ' + r.status }, tr); return null; }
          lastVoice = r.headers.get('X-Sifra-Provider') || ''; showCredit();
          stage('tts', { ok: true, ms: tnow() - t0, provider: lastVoice, cached: r.headers.get('X-Sifra-Cached') === '1', fell_back_from: r.headers.get('X-Sifra-Fell-Back-From') }, tr);
          return r.blob();
        })).catch(() => null);
    const firstSound = provider => {
      if (opts && opts.onHeard) { try { opts.onHeard(); } catch (e) { /* never break speech */ } }   // sound really started (not blocked by autoplay)
      if (tr && !tr.ended && tr.first_sound_ms === undefined) { tr.first_sound_ms = tnow() - tr.t0; stage('first_sound', { provider }, tr); }
    };
    speakQ = speakQ.then(async () => {                  // sentences play in order, none is cut off
      try {
        if (gen !== speakGen) return;
        const blob = await audio;
        let played = false;
        if (blob && gen === speakGen) { const url = URL.createObjectURL(blob); try { await playUrl(url, () => firstSound(lastVoice)); played = true; } catch (e) { /* autoplay blocked */ } URL.revokeObjectURL(url); }
        if (!played && gen === speakGen) { if (!blob && tr) stage('tts', { ok: false, provider: 'browser', fallback: true }, tr); await browserSpeak(text, () => firstSound('browser')); }
      } finally {
        speaking = Math.max(0, speaking - 1); setMic();
        if (!speaking) { stopBargeWatch(); if (turn && turn.done && !turn.ended && !S.navExpect) endTurn(); listenSoon(); }
      }
    });
  }
  /* Leaving the page kills the audio, so "Opening Careers." used to be cut off mid-word. Navigation waits for what is
     already queued to finish, but never more than CFG.navWaitMs (a stuck voice must not trap the visitor on a page). */
  function whenQuiet(fn) {
    if (!speaking) return fn();
    let done = false; const go = () => { if (!done) { done = true; fn(); } };
    speakQ.then(go, go); setTimeout(go, CFG.navWaitMs);
  }
  function playUrl(url, onStart) {
    return new Promise((res, rej) => { const a = new Audio(url); audioEl = a; a.onplaying = () => onStart && onStart(); a.onended = a.onpause = () => res(); a.onerror = () => rej(new Error('audio')); a.play().catch(rej); });
  }
  /* fallback voice: prefer an Indian English one (Windows has Heera and Ravi) over the browser default */
  function browserSpeak(text, onStart) {
    return new Promise(res => {
      if (!window.speechSynthesis) return res();
      const u = new SpeechSynthesisUtterance(text); u.lang = CFG.lang;
      const vs = speechSynthesis.getVoices(); const v = vs.find(x => x.lang === CFG.lang && /heera|neerja/i.test(x.name)) || vs.find(x => x.lang === CFG.lang);
      if (v) u.voice = v;
      const safety = setTimeout(res, 4000 + text.length * 90);   // Chrome sometimes never fires onend
      u.onstart = () => onStart && onStart();
      u.onend = u.onerror = () => { clearTimeout(safety); res(); };
      speechSynthesis.speak(u);
    });
  }
  function stopSpeaking() {
    speakGen++; stopBargeWatch();
    if (audioEl) { try { audioEl.pause(); } catch (e) { /* gone */ } audioEl = null; }
    try { speechSynthesis.cancel(); } catch (e) { /* no TTS */ }
    speaking = 0; setMic();
  }
  /* demo limit: without their own key, a visitor gets a few turns on the site owner's credits (the server counts them) */
  let demo = { ok: true, limit: 0, used: 0, unlimited: true };
  async function demoTurn(count) {
    try {
      const r = await realFetch('/api/demo/turn', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sifra-Visitor': visitorId(), 'X-Sifra-Has-Key': anyKey() ? '1' : '' }, body: JSON.stringify({ count: !!count }) });
      if (r.ok || r.status === 402) demo = await r.json();
    } catch (e) { /* no server counter: nothing to enforce */ }
    renderDemo();
    return demo.ok !== false;
  }
  const DEMO_END = "That's the end of the free demo. To keep going and finish what you started, open the Key tab and add your own ElevenLabs, Deepgram or Sarvam key.";
  function openRoles() { const o = observe(); return o.links.filter(l => CFG.roleLinkPattern.test(new URL(l.href).pathname)).map(l => l.label); }
  function offerApply() {
    const roles = openRoles(); S.offer = roles.length ? 'apply' : null; save();
    if (roles.length) say('These roles are open: ' + roles.join(', ') + '. Would you like to apply for one of them?');
  }
  async function offerReply(text) {
    S.offer = null; save();
    const u = text.toLowerCase().replace(/[.!?,]/g, ' ').trim();
    const named = openRoles().map(l => ({ l, s: overlap(u, l) })).sort((a, b) => b.s - a.s)[0];
    if (named && named.s >= 0.5) { await handleIntent(classify('apply for ' + named.l), text); return true; }
    if (/^(yes|yeah|yep|sure|ok|okay|please|of course|i would|i'd like to|why not)\b/.test(u)) { await handleIntent(classify('apply for a role'), text); return true; }
    if (/^(no|nope|not now|maybe later|no thanks|nah)\b/.test(u)) { say('No problem. Ask me anything about the company or the roles.'); return true; }
    return false;   // something else: handle it normally
  }
  function keyReminder() {
    if (anyKey() || demo.unlimited || !demo.limit) return '';
    if (S.remindedAt != null && demo.used - S.remindedAt < 4) return '';   // not on every reply
    S.remindedAt = demo.used; save();
    const left = Math.max(0, demo.limit - demo.used);
    return ' You have ' + left + (left === 1 ? ' free turn' : ' free turns') + ' left in this demo. To keep going, add your own API key in the Key tab.';
  }
  const GREET = /^(hi+|hello+|hey+|hiya|namaste|good (morning|afternoon|evening))\b[\s,!.]*((sifra|there|everyone|everybody|all|guys|team|friend|buddy|bro)\b[\s,!.?]*){0,2}/i;
  function smallTalk(t) {
    const u = t.toLowerCase().replace(/[.!?,]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!u) return 'Hello! What would you like to know about the company?' + keyReminder();
    if (/^(how are you|how are you doing|how's it going)( sifra)?$/.test(u)) return "I'm doing well, thanks. What would you like to know about this site?";
    if (/^(thanks|thank you|thank you so much|thanks a lot|ok thanks|okay thanks)( sifra)?$/.test(u)) return "You're welcome.";
    if (/^(who are you|what are you|what can you do|what do you do|help)( sifra)?$/.test(u)) return "I'm Sifra, this site's voice assistant. Ask me about the site, ask me to open a page, or ask me to fill in a form for you. I'll always check with you before submitting anything." + keyReminder();
    if (/^(bye|goodbye|see you|good night)( sifra)?$/.test(u)) return 'Bye! Come back any time.';
    return null;
  }
  function greeting() {
    const base = "Hi, I'm Sifra, this website's assistant. I can tell you about the company, take you to any section, and help you apply for an open role.";
    if (demo.unlimited || !demo.limit) return base + ' Tap the mic or type to start.';
    return base + ' This is a demo with ' + demo.limit + ' free turns, so it ends quickly. To explore fully and finish tasks, open the Key tab and add your own API key.';
  }

  function showCredit() {   // names the voice in use; the ElevenLabs free plan asks for this attribution
    const c = ui && ui.root.querySelector('.sf-credit');
    const p = lastVoice || (voiceInfo && ttsServer(voiceInfo) && prefs.tts !== 'auto' ? prefs.tts : voiceInfo && voiceInfo.tts !== 'browser' && prefs.tts !== 'browser' ? voiceInfo.tts : '');
    if (c) c.textContent = (PROVIDER_NAMES[p] ? 'Voice by ' + PROVIDER_NAMES[p] : '') + (typeof recordOn !== 'undefined' && recordOn ? (PROVIDER_NAMES[p] ? ' · ' : '') + 'Recording on (debug)' : '');
  }
  function renderDemo() {
    const d = ui && ui.root.querySelector('.sf-demo'); if (!d) return;
    if (anyKey()) { d.textContent = 'Your key: no demo limit'; d.className = 'sf-demo sf-ok'; }
    else if (demo.unlimited || !demo.limit) { d.textContent = ''; d.className = 'sf-demo'; }
    else { const left = Math.max(0, demo.limit - demo.used); d.textContent = left ? 'Demo: ' + left + ' of ' + demo.limit + ' turns left' : 'Demo ended. Add a key to continue'; d.className = 'sf-demo' + (left ? '' : ' sf-end'); }
  }
  function renderKeys() {
    const list = ui && ui.root.querySelector('.sf-keylist'); if (!list) return;
    list.innerHTML = '';
    Object.entries(prefs.keys || {}).forEach(([p, k]) => {
      const row = document.createElement('div'); row.className = 'sf-chip';
      row.innerHTML = '<span></span><button type="button" aria-label="Remove key">&times;</button>';
      row.querySelector('span').textContent = PROVIDER_NAMES[p] + ' \u2022\u2022\u2022\u2022' + k.slice(-4);
      row.querySelector('button').onclick = () => { delete prefs.keys[p]; if (prefs.tts === p) prefs.tts = Object.keys(prefs.keys)[0] || 'auto'; savePrefs(); lastVoice = ''; renderKeys(); renderDemo(); showCredit(); };
      list.appendChild(row);
    });
  }
  function renderLog() {
    if (!ui) return;
    ui.log.innerHTML = '';
    S.log.slice(-40).forEach(m => { const d = document.createElement('div'); d.className = 'sf-msg-' + m.who; d.textContent = m.text; ui.log.appendChild(d); });
    ui.log.scrollTop = ui.log.scrollHeight;
    const last = who => ([...S.log].reverse().find(m => m.who === who) || {}).text || '';
    ui.root.querySelector('.sf-user-text').textContent = last('user');
    ui.root.querySelector('.sf-ai-text').textContent = last('agent');
  }
  /* Session recording for debugging: when the server has it on (local default), each line of the conversation
     is sent to results/sessions/ with its turn id, so a bad turn can be replayed next to its trace. */
  var recordOn = false;   // var, not let: showCredit() may read it before this line has run
  function loadRecordFlag() { realFetch('/api/config').then(r => r.json()).then(c => { recordOn = !!(c && c.record); showCredit(); }).catch(() => { }); }
  function record(who, text) {
    if (!recordOn) return;
    try {
      realFetch('/api/session', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ visitor: visitorId(), turn: (turn && turn.turn) || '', who, text: String(text).slice(0, 2000), path: location.pathname,
                               field: S.task && S.task.awaiting && S.task.awaiting.key || '' }) }).catch(() => { });
    } catch (e) { /* recording must never break the agent */ }
  }
  /* the Trace tab: what each component is, then each recent turn stage by stage (timings only, no words) */
  let pipe = null;
  async function loadPipeline() { try { pipe = await (await realFetch('/api/config')).json(); } catch (e) { pipe = null; } renderTrace(); }
  function renderTrace() {
    const box = ui && ui.root.querySelector('.sf-turns'); if (!box || ui.root.querySelector('.sf-trace').hidden) return;
    const pp = ui.root.querySelector('.sf-pipe');
    pp.textContent = '';
    if (pipe) [['Hearing', pipe.stt], ['Routing', [pipe.router]], ['Thinking (fast)', (pipe.llm || {}).fast], ['Thinking (big)', (pipe.llm || {}).big], ['Speaking', pipe.tts]].forEach(([k, v]) => {
      const d = document.createElement('div'); const b = document.createElement('b'); b.textContent = k + ': '; d.appendChild(b);
      d.appendChild(document.createTextNode((v || []).join(' \u2192 '))); pp.appendChild(d);
    });
    box.textContent = '';
    const list = (S.traces || []).slice(-8).reverse(); if (turn && !turn.ended) list.unshift(turn);
    if (!list.length) { box.textContent = 'No turns yet. Say or type something.'; return; }
    const sec = ms => (ms / 1000).toFixed(2) + ' s';
    list.forEach(t => {
      const card = document.createElement('div'); card.className = 'sf-turn';
      const h = document.createElement('h4');
      h.textContent = (t.kind === 'voice' ? 'Spoken' : 'Typed') + ' turn ' + (t.route ? '\u00b7 ' + t.route + (t.intent ? ' / ' + t.intent : '') + ' ' : '');
      const sp = document.createElement('span');
      sp.textContent = (t.first_sound_ms !== undefined ? 'first sound ' + sec(t.first_sound_ms) + ' \u00b7 ' : '') + (t.ended ? sec(t.ms) + (t.outcome && t.outcome !== 'done' ? ' \u00b7 ' + t.outcome : '') : 'running');
      h.appendChild(sp); card.appendChild(h);
      t.stages.forEach(st => {
        const row = document.createElement('div'); row.className = 'sf-st' + (st.ok === false || st.verified === false ? ' sf-bad' : '');
        const at = document.createElement('span'); at.className = 'sf-at'; at.textContent = '+' + st.at; row.appendChild(at);
        const rest = Object.entries(st).filter(([k]) => !['stage', 'at'].includes(k)).map(([k, v]) => k === 'ms' ? v + ' ms' : k + '=' + v).join(' ');
        const tx = document.createElement('span'); tx.textContent = st.stage + ' ' + rest; row.appendChild(tx);
        card.appendChild(row);
      });
      box.appendChild(card);
    });
  }
  function showTab(name) {
    if (!ui) return;
    ui.root.querySelectorAll('.sf-tab').forEach(b => b.setAttribute('aria-selected', b.dataset.tab === name ? 'true' : 'false'));
    ui.root.querySelectorAll('.sf-pane').forEach(p => { p.hidden = p.dataset.pane !== name; });
    if (name === 'chat') ui.log.scrollTop = ui.log.scrollHeight;
    if (name === 'trace') loadPipeline();
  }
  function openPanel(open) { S.open = open; save(); if (ui) ui.root.classList.toggle('sf-open', open); }
  const MIC_SVG = '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v4M8 21h8"/></svg>';
  const CSS = `
#sifra-root{--bg:#050816;--bd:rgba(255,255,255,.08);--glow:rgba(168,85,247,.18);--orb:linear-gradient(135deg,#4cc9ff,#7c3aed,#ec4899);--fg:#fff;--sub:rgba(255,255,255,.68);--acc:#22e3a6;--btn:linear-gradient(135deg,#7c3aed,#4f8cff);--btnglow:0 0 35px rgba(124,58,237,.55),0 0 90px rgba(79,140,255,.3);--field:rgba(255,255,255,.07);font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif}
#sifra-root.theme-light{--bg:linear-gradient(135deg,#fff,#eef6ff);--bd:#dbeafe;--glow:rgba(59,130,246,.12);--orb:linear-gradient(135deg,#7dd3fc,#67e8f9,#f5d0fe);--fg:#081028;--sub:#475569;--acc:#3b82f6;--btn:linear-gradient(135deg,#60a5fa,#06b6d4);--btnglow:0 0 30px rgba(59,130,246,.38);--field:rgba(8,16,40,.06)}
#sifra-root.theme-neon{--bg:#03120d;--bd:rgba(16,185,129,.18);--glow:rgba(16,185,129,.18);--orb:linear-gradient(135deg,#34d399,#10b981,#14b8a6);--fg:#ecfdf5;--sub:rgba(209,250,229,.72);--acc:#6ee7b7;--btn:linear-gradient(135deg,#10b981,#22c55e);--btnglow:0 0 38px rgba(16,185,129,.45)}
#sifra-root.theme-glass{--bg:rgba(0,0,0,.28);--glow:rgba(255,255,255,.05);--orb:linear-gradient(135deg,#bae6fd,#c4b5fd,#f5d0fe);--acc:#a5f3fc;--btn:linear-gradient(135deg,#38bff8a3,#8a5cf6a8);--btnglow:0 0 35px rgba(34,211,238,.34)}
#sifra-root .sf-launch{position:fixed;right:18px;bottom:18px;width:64px;height:64px;border:0;border-radius:999px;cursor:pointer;z-index:2147483646;color:#fff;background:var(--btn);box-shadow:var(--btnglow);display:flex;align-items:center;justify-content:center}
#sifra-root .sf-pop{position:fixed;right:18px;bottom:96px;width:360px;height:560px;max-height:calc(100vh - 116px);border-radius:32px;overflow:hidden;z-index:2147483647;background:var(--bg);border:1px solid var(--bd);box-shadow:0 20px 80px rgba(0,0,0,.32);color:var(--fg);display:none;flex-direction:column;backdrop-filter:blur(45px)}
#sifra-root.sf-open .sf-pop{display:flex}
#sifra-root .sf-pop::before{content:"";position:absolute;inset:0;background:radial-gradient(circle at top,var(--glow),transparent 45%);pointer-events:none}
#sifra-root .sf-tabs{position:relative;display:flex;gap:4px;margin:14px 16px 0;padding:4px;border-radius:999px;background:var(--field)}
#sifra-root .sf-tab{flex:1;border:0;background:none;color:var(--sub);border-radius:999px;padding:6px 0;font:600 13px system-ui;cursor:pointer}
#sifra-root .sf-tab[aria-selected=true]{background:var(--btn);color:#fff}
#sifra-root .sf-pane{position:relative;flex:1;min-height:0;display:flex;flex-direction:column;padding:12px 20px 14px}
#sifra-root .sf-pane[hidden]{display:none}
#sifra-root .sf-voice{align-items:center;text-align:center}
#sifra-root .sf-orb{width:96px;height:96px;border-radius:999px;background:var(--orb);margin-top:6px;animation:sfpulse 2s infinite;box-shadow:0 0 60px var(--glow)}
#sifra-root.sf-talking .sf-orb{animation-duration:.7s}
@keyframes sfpulse{50%{transform:scale(1.05)}}
#sifra-root .sf-title{margin:12px 0 0;font-size:24px;font-weight:700;line-height:1.1}
#sifra-root .sf-sub{margin:6px 0 0;font-size:13px;color:var(--sub)}
#sifra-root .sf-status{margin-top:12px;font-weight:700;color:var(--acc)}
#sifra-root .sf-wave{display:flex;gap:5px;align-items:flex-end;height:24px;margin-top:4px;opacity:0;transition:.3s}
#sifra-root.sf-listening .sf-wave{opacity:1}
#sifra-root .sf-wave span{width:5px;border-radius:9px;background:var(--acc);animation:sfwave 1.2s infinite ease-in-out}
#sifra-root .sf-wave span:nth-child(2n){height:24px;animation-delay:.2s}#sifra-root .sf-wave span:nth-child(2n+1){height:12px}
@keyframes sfwave{50%{transform:scaleY(1.3);opacity:1}0%,100%{opacity:.4}}
#sifra-root .sf-user-text{margin-top:8px;font-weight:600;font-size:14px;min-height:20px}
#sifra-root .sf-ai-text{margin-top:4px;font-size:13px;color:var(--sub);max-height:84px;overflow:auto;min-height:18px}
#sifra-root .sf-mic{margin-top:auto;width:72px;height:72px;border:0;border-radius:999px;cursor:pointer;color:#fff;background:var(--btn);box-shadow:var(--btnglow);display:flex;align-items:center;justify-content:center;flex:none}
#sifra-root.sf-voice-on .sf-mic{outline:3px solid var(--acc);outline-offset:4px}
#sifra-root .sf-foot{display:flex;justify-content:space-between;gap:8px;width:100%;margin-top:10px;font-size:11px;color:var(--sub)}
#sifra-root .sf-demo.sf-end{color:#f87171;font-weight:600}#sifra-root .sf-demo.sf-ok{color:var(--acc)}
#sifra-root .sf-log{flex:1;overflow:auto;display:flex;flex-direction:column;gap:8px;padding-bottom:8px}
#sifra-root .sf-log div{max-width:85%;padding:8px 12px;border-radius:16px;font-size:13px}
#sifra-root .sf-msg-agent{background:var(--field);align-self:flex-start;border-bottom-left-radius:4px}
#sifra-root .sf-msg-user{background:var(--btn);color:#fff;align-self:flex-end;border-bottom-right-radius:4px}
#sifra-root form.sf-type{display:flex;gap:6px}
#sifra-root input,#sifra-root select{flex:1;min-width:0;background:var(--field);color:var(--fg);border:1px solid var(--bd);border-radius:999px;padding:9px 14px;font:13px system-ui;outline:none}
#sifra-root select option{color:#081028}
#sifra-root .sf-send,#sifra-root .sf-save{border:0;border-radius:999px;padding:0 16px;color:#fff;background:var(--btn);font:600 13px system-ui;cursor:pointer}
#sifra-root .sf-keyform{display:flex;flex-direction:column;gap:10px;margin-top:6px}
#sifra-root .sf-keyform .sf-line{display:flex;gap:6px}
#sifra-root .sf-keyform h3{margin:4px 0 0;font-size:18px}
#sifra-root .sf-keyform p{margin:0;font-size:12px;color:var(--sub)}
#sifra-root .sf-keyform label.sf-check{display:flex;gap:6px;align-items:center;font-size:12px;color:var(--sub)}
#sifra-root .sf-keyform label.sf-check input{flex:none}
#sifra-root .sf-chip{display:flex;justify-content:space-between;align-items:center;background:var(--field);border-radius:999px;padding:6px 6px 6px 14px;font-size:13px}
#sifra-root .sf-chip button{border:0;background:none;color:var(--sub);font-size:18px;cursor:pointer;width:28px}
#sifra-root .sf-keymsg{min-height:16px;color:var(--acc)!important}
@media(max-width:640px){#sifra-root .sf-pop{width:calc(100vw - 24px);right:12px;bottom:90px}}
#sifra-root .sf-trace{overflow:auto;font-size:12px}
#sifra-root .sf-pipe{color:var(--sub);margin-bottom:8px;line-height:1.5}
#sifra-root .sf-pipe b{color:var(--fg)}
#sifra-root .sf-turn{background:var(--field);border-radius:14px;padding:8px 10px;margin-bottom:8px}
#sifra-root .sf-turn h4{margin:0 0 4px;font-size:12px}
#sifra-root .sf-turn h4 span{color:var(--acc);font-weight:600}
#sifra-root .sf-st{display:flex;gap:6px;font:11px/1.5 ui-monospace,Consolas,monospace;color:var(--sub)}
#sifra-root .sf-st .sf-at{width:44px;text-align:right;flex:none}
#sifra-root .sf-st.sf-bad{color:#f87171}
.sifra-hl{outline:3px solid #f5a524!important;outline-offset:2px}`;
  function buildUI() {
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    const root = document.createElement('div'); root.id = 'sifra-root'; root.setAttribute('data-sifra-ui', '1');
    root.className = 'theme-' + (script?.dataset.theme || 'dark');
    root.innerHTML = `
<button type="button" class="sf-launch" aria-label="Open Sifra">${MIC_SVG}</button>
<div class="sf-pop" role="dialog" aria-label="Sifra assistant">
  <div class="sf-tabs" role="tablist">
    <button type="button" class="sf-tab" role="tab" data-tab="voice">Voice</button>
    <button type="button" class="sf-tab" role="tab" data-tab="chat">Chat</button>
    <button type="button" class="sf-tab" role="tab" data-tab="key">Key</button>
    <button type="button" class="sf-tab" role="tab" data-tab="trace">Trace</button>
  </div>
  <div class="sf-pane sf-voice" data-pane="voice">
    <div class="sf-orb"></div>
    <h2 class="sf-title">Hello! I'm Sifra</h2>
    <p class="sf-sub">Ask about this website,<br>or ask me to do something on it.</p>
    <div class="sf-status" aria-live="polite">Tap the mic to speak</div>
    <div class="sf-wave"><span></span><span></span><span></span><span></span><span></span></div>
    <div class="sf-user-text"></div>
    <div class="sf-ai-text" aria-live="polite"></div>
    <button type="button" class="sf-mic" aria-label="Microphone">${MIC_SVG}</button>
    <div class="sf-foot"><span class="sf-demo"></span><span class="sf-credit"></span></div>
  </div>
  <div class="sf-pane" data-pane="chat" hidden>
    <div class="sf-log"></div>
    <form class="sf-type"><input aria-label="Type to Sifra" placeholder="Type a request"><button type="submit" class="sf-send">Send</button></form>
  </div>
  <div class="sf-pane sf-trace" data-pane="trace" hidden>
    <div class="sf-pipe"></div>
    <div class="sf-turns"></div>
  </div>
  <div class="sf-pane" data-pane="key" hidden>
    <div class="sf-keyform">
      <h3>Use your own key</h3>
      <p>Add a voice key to remove the demo limit. Pick the provider, paste the key, and save.</p>
      <div class="sf-line"><select aria-label="Provider"><option value="elevenlabs">ElevenLabs</option><option value="deepgram">Deepgram</option><option value="sarvam">Sarvam</option></select></div>
      <div class="sf-line"><input type="password" class="sf-keyin" aria-label="API key" placeholder="Paste your API key" autocomplete="off" spellcheck="false"><button type="button" class="sf-save">Save</button></div>
      <label class="sf-check"><input type="checkbox" class="sf-remember"> Remember on this device</label>
      <p class="sf-keymsg"></p>
      <div class="sf-keylist"></div>
      <p>Your key stays in this browser. It goes through this site's server only to reach that provider, and is never saved there.</p>
    </div>
  </div>
</div>`;
    document.body.appendChild(root);
    ui = { root, log: root.querySelector('.sf-log'), input: root.querySelector('.sf-type input') };
    root.querySelector('.sf-launch').onclick = () => openPanel(!S.open);
    root.querySelectorAll('.sf-tab').forEach(b => { b.onclick = () => showTab(b.dataset.tab); });
    root.querySelector('.sf-type').onsubmit = e => { e.preventDefault(); const v = ui.input.value.trim(); ui.input.value = ''; if (v) hear(v); };
    root.querySelector('.sf-mic').onclick = toggleVoice;
    const keyIn = root.querySelector('.sf-keyin'), prov = root.querySelector('.sf-keyform select'), msg = root.querySelector('.sf-keymsg');
    root.querySelector('.sf-remember').checked = !!prefs.remember;
    root.querySelector('.sf-save').onclick = async () => {
      const k = keyIn.value.trim(); if (!k) { msg.textContent = 'Paste a key first.'; return; }
      prefs.keys = Object.assign({}, prefs.keys, { [prov.value]: k }); prefs.tts = prov.value;
      prefs.remember = root.querySelector('.sf-remember').checked; savePrefs();
      keyIn.value = ''; lastVoice = ''; msg.textContent = PROVIDER_NAMES[prov.value] + ' key saved. No demo limit now.';
      renderKeys(); showCredit(); await demoTurn(false);
    };
    showTab('voice'); openPanel(S.open !== false);
    renderLog(); renderKeys(); setMic(); showCredit();
  }
  let rec = null, thinking = false;
  function setMic() {
    if (!ui) return;
    const st = rec ? 'Listening...' : thinking ? 'Hearing you...' : busy ? 'Thinking...' : speaking ? (barge ? 'Speaking... (talk to interrupt)' : 'Speaking...') : S.voice ? 'Mic is on' : 'Tap the mic to speak';
    ui.root.querySelector('.sf-status').textContent = st;
    ui.root.classList.toggle('sf-listening', !!rec);
    ui.root.classList.toggle('sf-talking', !!speaking);
    ui.root.classList.toggle('sf-voice-on', !!S.voice);
  }
  const lastAgent = () => ([...S.log].reverse().find(m => m.who === 'agent') || {}).text || '';
  /* one listening turn. `track` lets tests feed recorded audio through exactly the same path as the microphone.
     Uses faster-whisper on the local server when it is there, else the browser's own recogniser. */
  async function listen(track) {
    const v = await voiceStatus();
    return sttServer(v) ? listenWhisper(track) : listenBrowser(track);
  }
  let micStream = null, micOverride = null;
  async function getMic() {
    if (micOverride) return micOverride;               // tests feed a recorded voice through the same path
    if (micStream && micStream.getAudioTracks().some(t => t.readyState === 'live')) return micStream;
    micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    return micStream;
  }
  function releaseMic() { if (micStream) { micStream.getTracks().forEach(t => t.stop()); micStream = null; } }
  /* ---------- voice interrupts (barge-in) ----------
     While Sifra talks, the mic keeps watching (the browser's echo cancellation is on). Sound counts as the visitor
     interrupting only if it is clearly louder than Sifra's own voice as the mic hears it (measured in the first
     moments of each answer) and lasts about 300 ms, so echo, a cough or a bump don't count. Recording starts at
     the first loud moment, so the beginning of the visitor's words isn't lost, then becomes a normal listening turn. */
  let barge = null;
  async function startBargeWatch() {
    if (!CFG.bargeIn || !S.voice || barge) return;
    const v = await voiceStatus(); if (!sttServer(v) || !speaking || barge) return;
    let stream; try { stream = await getMic(); } catch (e) { return; }
    if (!speaking || barge || !S.voice) return;
    const ctx = new AudioContext(); const an = ctx.createAnalyser(); an.fftSize = 1024; ctx.createMediaStreamSource(stream).connect(an);
    const buf = new Float32Array(an.fftSize), t0 = now();
    const b = barge = { ctx, echo: 0, loud: 0, quiet: 0, mr: null, chunks: [], handed: false };
    b.timer = setInterval(() => {
      an.getFloatTimeDomainData(buf); let s = 0; for (const x of buf) s += x * x; const rms = Math.sqrt(s / buf.length);
      if (now() - t0 < CFG.bargeCalibrateMs) { b.echo = Math.max(b.echo, rms); return; }
      const th = Math.max(CFG.bargeMinLevel, b.echo * CFG.bargeEchoRatio);
      if (rms > th) {
        b.quiet = 0;
        if (!b.mr) { b.chunks = []; const mr = b.mr = new MediaRecorder(stream); mr.ondataavailable = e => { if (e.data.size) b.chunks.push(e.data); }; mr.start(250); b.onset = now(); }
        if (++b.loud >= CFG.bargeFrames) interrupt(b, stream, th);
      } else if (b.mr && ++b.quiet > 6) { try { b.mr.stop(); } catch (e) { /* stopped */ } b.mr = null; b.loud = 0; b.quiet = 0; }   // too short: not an interruption
    }, 50);
  }
  function stopBargeWatch() {
    const b = barge; if (!b) return; barge = null;
    clearInterval(b.timer); try { b.ctx.close(); } catch (e) { /* closed */ }
    if (b.mr && !b.handed) { try { b.mr.stop(); } catch (e) { /* stopped */ } }
  }
  function interrupt(b, stream, level) {
    b.handed = true; stopBargeWatch();
    const tr = turn;
    if (tr && !tr.ended) { tr.barge_in = true; stage('barge_in', { echo: +b.echo.toFixed(3), level: +level.toFixed(3) }, tr); }
    stopSpeaking();                                     // cuts the audio and drops every sentence not yet spoken
    if (tr && !tr.ended) endTurn('interrupted', tr);
    listenWhisper(null, { stream, mr: b.mr, chunks: b.chunks, level, onset: b.onset });
  }

  function listenWhisper(track, pre) {
    return new Promise(async resolve => {
      let stream;
      if (pre) stream = pre.stream;
      else try { stream = track ? new MediaStream([track]) : await getMic(); }
      catch (e) { S.voice = false; save(); setMic(); say('I need microphone permission to listen. You can type instead.'); return resolve({ error: 'not-allowed' }); }
      // simple voice-activity detection: record until the speaker has been quiet for a moment
      const ctx = new AudioContext(); const an = ctx.createAnalyser(); an.fftSize = 1024; ctx.createMediaStreamSource(stream).connect(an);
      const buf = new Float32Array(an.fftSize);
      const mr = pre ? pre.mr : new MediaRecorder(stream); const chunks = pre ? pre.chunks : [];
      if (!pre) mr.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      // after an interruption the person is already talking: skip the noise calibration and the speech check
      let sawSpeech = !!pre, aborted = false, done = false, lastLoud = 0, floor = pre ? pre.level / 3 : 0, loud = pre ? 8 : 0, firstLoud = null; const t0 = now();
      const me = { abort() { aborted = true; finish(); }, bargeIn: !!pre };
      rec = me; setMic();
      const timer = setInterval(() => {
        an.getFloatTimeDomainData(buf); let s = 0; for (const x of buf) s += x * x; const rms = Math.sqrt(s / buf.length);
        const t = now() - t0;
        if (!pre && t < 250) { floor = Math.max(floor, rms); return; }          // room noise before the person speaks
        if (rms > Math.min(0.06, Math.max(0.015, floor * 3))) { if (firstLoud === null) firstLoud = t; if (++loud >= Math.ceil(CFG.minSpeechMs / 50)) sawSpeech = true; lastLoud = t; }   // samples are 50 ms apart
        if ((sawSpeech && t - lastLoud > CFG.endSilenceMs) || (!sawSpeech && t > CFG.noSpeechMs) || t > CFG.listenTimeoutMs) finish();
      }, 50);
      function finish() { if (done) return; done = true; clearInterval(timer); if (mr.state !== 'inactive') mr.stop(); else after(); }
      mr.onstop = after;
      if (!pre) mr.start(250);
      async function after() {
        try { ctx.close(); } catch (e) { /* closed */ }
        if (rec === me) rec = null;
        if (aborted || !sawSpeech) { setMic(); resolve(null); if (!aborted) listenSoon(); return; }
        // the turn starts when the person stopped talking: that is the moment latency is felt from
        const waited = now() - t0 - lastLoud;
        const tr = startTurn('voice', tnow() - Math.round(waited));
        stage('vad', { speech_ms: Math.round(lastLoud - (pre ? pre.onset - t0 : firstLoud || 0)), wait_ms: Math.round(waited), after_interrupt: pre ? true : undefined }, tr);
        thinking = true; setMic();
        let text = '', error = null; const ts = tnow();
        // A dropped connection is retried once with the same recording; the browser's recogniser takes over only after
        // two turns in a row fail (one network blip used to switch hearing off for the rest of the visit).
        const send = () => realFetch('/api/voice/stt', { method: 'POST', headers: voiceHeaders(Object.assign({ 'Content-Type': mr.mimeType || 'audio/webm', 'X-Sifra-Prompt': encodeURIComponent(lastAgent()), 'X-Sifra-Prefer': prefs.stt }, turnHeader(tr))), body: new Blob(chunks, { type: mr.mimeType }) });
        let retried = false;
        try {
          let r;
          try { r = await send(); } catch (e) { retried = true; await sleep(300); r = await send(); }
          const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); text = j.text; sttFails = 0;
          stage('stt', { ok: true, ms: tnow() - ts, provider: j.provider, fell_back_from: Object.keys(j.fell_back_from || {}).join(','), empty: text ? undefined : true, retried: retried || undefined }, tr);
        } catch (e) {
          error = String(e.message || e);
          if (error === 'rate_limited') {                  // too many requests from this address: busy, not broken
            stage('stt', { ok: false, ms: tnow() - ts, error }, tr); thinking = false; setMic();
            say("I'm getting a lot of requests right now. Please wait a few seconds and try again.");
            endTurn('rate_limited', tr); resolve({ error }); return;
          }
          if (++sttFails >= 2) sttBroken = true;          // every server option keeps failing: use the browser's recogniser
          stage('stt', { ok: false, ms: tnow() - ts, error: error.slice(0, 120), retried: retried || undefined, gave_up: sttBroken || undefined }, tr);
        }
        thinking = false; setMic();
        if (!text) { endTurn(error ? 'stt_failed' : 'nothing_heard', tr); if (!error) missed(); resolve(error ? { error } : null); listenSoon(); return; }
        misses = 0;
        resolve(text);
        await hear(text);
        listenSoon();
      }
    });
  }
  function listenBrowser(track) {
    return new Promise(resolve => {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) { S.voice = false; save(); say('This browser has no speech recognition. You can type instead.'); return resolve(null); }
      const r = new SR(); r.lang = CFG.lang; r.interimResults = false; r.continuous = false;
      let heard = null, error = null, sawSpeech = false, done = false;
      r.onspeechstart = () => { sawSpeech = true; };
      r.onresult = e => { heard = e.results[0][0].transcript; };
      // Chrome sometimes never ends a turn after a very short word, which would leave the mic stuck
      const watchdog = setTimeout(() => { try { r.abort(); } catch (e) { /* already stopped */ } setTimeout(() => r.onend(), 500); }, CFG.listenTimeoutMs);
      r.onerror = e => { error = e.error; if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { S.voice = false; save(); say('I need microphone permission to listen. You can type instead.'); } };
      r.onend = async () => {
        if (done) return; done = true; clearTimeout(watchdog);
        const interrupted = rec !== r;                // stopped on purpose, e.g. because the agent started talking
        if (rec === r) rec = null; setMic();
        if (!heard && sawSpeech && !interrupted) missed(); else if (heard) misses = 0;
        resolve(heard || (error ? { error } : null));
        if (heard) { const tr = startTurn('voice'); stage('stt', { ok: true, provider: 'browser' }, tr); }
        if (heard) await hear(heard);
        listenSoon();
      };
      rec = r; setMic();   // r.abort() is what stopListening() calls, same as the Whisper path's object
      try { track ? r.start(track) : r.start(); } catch (e) { rec = null; setMic(); resolve({ error: e.message }); }
    });
  }
  function listenSoon() { setTimeout(() => { if (S.voice && !rec && !speaking && !busy) listen(); }, 700); }
  let misses = 0;
  function missed() { if (++misses === 1) say("Sorry, I didn't catch that. Could you say it again?"); }   // never repeat it in a loop
  function stopListening() { if (rec) { const r = rec; rec = null; try { r.abort(); } catch (e) { /* already stopped */ } setMic(); } }
  function toggleVoice() {
    S.voice = !S.voice; save();
    // The intro is spoken on page load if the browser allows sound. Only if it was never heard (autoplay blocked)
    // does turning the mic on speak it; otherwise a short cue, so the visitor doesn't hear the same intro twice.
    if (S.voice) { stopSpeaking(); if (!S.greetSpoken) { S.greetSpoken = true; save(); speakAloud(greeting()); } else speakAloud("I'm listening."); } else { stopListening(); stopSpeaking(); releaseMic(); }
    setMic();
  }

  /* ---------- 1. observation ---------- */
  const ids = new WeakMap(); let idN = 0;
  const idOf = el => { if (!ids.has(el)) { ids.set(el, 'e' + (++idN)); } el.setAttribute('data-sifra-id', ids.get(el)); return ids.get(el); };
  const byId = id => document.querySelector('[data-sifra-id="' + id + '"]');
  function visible(el) {
    if (!el.isConnected || el.closest('[data-sifra-ui],[aria-hidden="true"],[hidden],[inert]')) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  }
  const isChecked = el => el.getAttribute('role') === 'checkbox' ? el.getAttribute('aria-checked') === 'true' : !!el.checked;
  const clean = s => (s || '').replace(/\s+/g, ' ').trim();
  function labelText(l) { const c = l.cloneNode(true); c.querySelectorAll('input,select,textarea,button').forEach(x => x.remove()); return clean(c.textContent); }
  function groupLabel(el) {
    const fs = el.closest('fieldset'); const lg = fs && fs.querySelector('legend'); if (lg) return clean(lg.textContent);
    const rg = el.closest('[role=radiogroup],[role=group]');
    if (rg) { const lb = rg.getAttribute('aria-labelledby'); if (lb) return clean(lb.split(/\s+/).map(i => document.getElementById(i)?.textContent || '').join(' ')); if (rg.getAttribute('aria-label')) return rg.getAttribute('aria-label'); }
    return '';
  }
  function accName(el) {
    let v = el.getAttribute('aria-label'); if (v) return clean(v);
    v = el.getAttribute('aria-labelledby');
    if (v) { const t = clean(v.split(/\s+/).map(i => document.getElementById(i)?.textContent || '').join(' ')); if (t) return t; }
    if (el.labels && el.labels.length) return clean([...el.labels].map(labelText).join(' '));
    const tag = el.tagName;
    if (tag === 'INPUT' && ['submit', 'button'].includes(el.type)) return clean(el.value);
    if (tag === 'A' || tag === 'BUTTON' || el.getAttribute('role')) return clean(el.innerText || el.textContent);
    v = nearbyText(el); if (v) return v;
    v = el.getAttribute('placeholder') || el.getAttribute('title'); if (v) return clean(v);
    return clean((el.name || el.id || '').replace(/[_-]/g, ' '));
  }
  // label-less markup: text in the previous table cell, or the text/element just before the control
  function nearbyText(el) {
    const td = el.closest('td,th'); const prev = td && td.previousElementSibling;
    if (prev && clean(prev.textContent)) return clean(prev.textContent).slice(0, 60);
    let n = el.previousSibling;
    while (n) { const t = clean(n.textContent); if (t) return t.slice(-60); n = n.previousSibling; }
    return '';
  }
  function describe(el) {
    const tag = el.tagName, type = (el.type || '').toLowerCase();
    let label = accName(el);
    const aria = el.getAttribute('role');
    const kind = aria === 'checkbox' ? 'checkbox' : aria === 'button' ? 'button' : tag === 'A' ? 'link' : tag === 'SELECT' ? 'select' : tag === 'TEXTAREA' ? 'text' :
      type === 'radio' ? 'radio' : type === 'checkbox' ? 'checkbox' : type === 'file' ? 'file' :
        type === 'password' ? 'password' : (type === 'submit' || tag === 'BUTTON' || type === 'button') ? 'button' : 'text';
    const hay = (label + ' ' + (el.name || '') + ' ' + (el.id || '') + ' ' + (el.autocomplete || '')).toLowerCase();
    const d = { id: idOf(el), tag, kind, type, label, name: el.name || '', required: !!el.required || el.getAttribute('aria-required') === 'true', risk: 'safe', blocked: null };
    // -- policy: what may the agent never do, and what needs the human
    if (kind === 'password') d.blocked = 'password';
    else if (kind === 'file') d.blocked = 'file_upload';
    else if (/captcha|not a robot|recaptcha|hcaptcha|turnstile/.test(hay) || el.closest('.g-recaptcha,.h-captcha,.cf-turnstile,[data-sitekey],[class*="captcha" i],[id*="captcha" i]')) d.blocked = 'captcha';
    else if (/card.?number|cc-number|cc-csc|cc-exp|\bcvv\b|\bcvc\b|security code|expiry/.test(hay)) d.blocked = 'payment_details';
    else if (/\botp\b|one.?time (pass|code)|verification code/.test(hay)) d.blocked = 'otp';
    else if (/aadhaar|aadhar|\bssn\b|social security|passport|\bpan (card|number)\b|bank account|\bifsc\b/.test(hay)) d.blocked = 'government_or_bank_id';
    if (kind === 'button' || kind === 'link') d.risk = actionRisk(el, kind, label);
    if (kind === 'link') d.href = el.href;
    if (kind === 'select') d.options = [...el.options].filter(o => o.value !== '' || o.text.trim()).map(o => clean(o.text)).filter(t => !/^(choose|select|--|-)/i.test(t));
    if (kind === 'radio') { d.value = el.value; d.checked = el.checked; }
    return d;
  }
  function actionRisk(el, kind, label) {
    const t = label.toLowerCase();
    const destructive = /\b(delete|remove|unsubscribe|close account|deactivate|clear all|log ?out|sign ?out)\b|cancel (my |the )?(subscription|order|account)/.test(t);
    if (destructive) return 'irreversible';
    if (kind === 'link') {
      let href = ''; try { href = new URL(el.href).pathname + new URL(el.href).search; } catch (e) { /* malformed href */ }
      return /delete|remove|logout|unsubscribe/.test(href) ? 'irreversible' : 'safe';
    }
    const form = el.form || el.closest('form');
    const isSubmit = (el.tagName === 'BUTTON' && (el.type === 'submit')) || (el.tagName === 'INPUT' && el.type === 'submit');
    if (isSubmit) return form && (form.method || 'get').toLowerCase() === 'get' ? 'safe' : 'irreversible';  // GET has no side effects
    if (/\b(submit|send|apply|place order|pay|buy|purchase|confirm|book|checkout|check out|register|sign up|subscribe|donate|publish)\b/.test(t)) return 'irreversible';
    // default-deny inside a form that writes: only plainly navigational buttons are safe
    if (form && (form.method || 'get').toLowerCase() !== 'get' && !/^(next|continue|back|previous|prev|show|hide|toggle|more|preview)\b/i.test(t)) return 'irreversible';
    return 'safe';
  }
  function observe() {
    const q = 'a[href],button,input,select,textarea,[role=button],[role=checkbox]';
    const controls = [...document.querySelectorAll(q)].filter(e => visible(e) && e.type !== 'hidden').map(describe);
    const h1 = clean(document.querySelector('h1')?.textContent);
    const links = controls.filter(c => c.kind === 'link' && sameOrigin(c.href));
    const forms = [...document.forms].filter(visible).map(f => formModel(f));
    return { url: location.pathname, title: document.title, h1, links, controls, forms };
  }
  function formModel(f) {
    const fields = []; const seenRadio = {};
    [...f.querySelectorAll('input,select,textarea,[role=checkbox]')].filter(e => visible(e) && e.type !== 'hidden' && !['submit', 'button'].includes(e.type)).forEach(el => {
      const d = describe(el);
      if (d.kind === 'radio') {
        const opt = { id: d.id, label: d.label, value: d.value };
        if (seenRadio[d.name]) { seenRadio[d.name].options.push(opt); return; }
        d.label = groupLabel(el) || d.name.replace(/[_-]/g, ' ');
        d.options = [opt]; seenRadio[d.name] = d;
      }
      fields.push(d);
    });
    // unique keys even if two fields share a label
    const cnt = {}; fields.forEach(d => { const k = norm(d.label) || d.name; cnt[k] = (cnt[k] || 0) + 1; d.key = cnt[k] > 1 ? k + ' ' + cnt[k] : k; });
    const buttons = [...f.querySelectorAll('button,input[type=submit],[role=button]')].filter(visible).map(describe);
    return { el: f, id: idOf(f), method: (f.method || 'get').toLowerCase(), fields, buttons };
  }
  function pickForm(obs) {
    const c = obs.forms.filter(f => !(f.el.getAttribute('role') === 'search' || (f.method === 'get' && f.fields.length <= 1)) && (f.fields.length >= 2 || f.fields.some(x => x.kind === 'password')));
    return c.sort((a, b) => b.fields.length - a.fields.length)[0] || null;
  }
  const sameOrigin = h => { try { return new URL(h, location.href).origin === location.origin; } catch (e) { return false; } };

  /* ---------- 4. gate: single-use confirmation token bound to what the user heard ---------- */
  let token = null;
  function digestFor(el) {
    const form = el.form || el.closest('form');
    if (!form) return hash('btn|' + accName(el) + '|' + location.pathname);
    const rows = [...form.elements].filter(e => e.name && !['submit', 'button', 'password'].includes(e.type)).map(e => {
      let v = e.value; if (e.type === 'checkbox' || e.type === 'radio') v = e.checked ? 'on' : ''; if (e.type === 'file') v = e.files && e.files.length ? e.files[0].name : '';
      return e.name + '=' + v;
    });
    return hash(rows.join('&') + '|' + accName(el) + '|' + (form.getAttribute('action') || '') + '|' + location.pathname);
  }
  function issueToken(actionId) { const el = byId(actionId); token = { actionId, digest: digestFor(el), exp: Date.now() + CFG.tokenTtlMs, used: false }; }
  function tokenValid(el, id) { return !!token && !token.used && token.actionId === id && Date.now() < token.exp && token.digest === digestFor(el); }

  /* ---------- 3. tools: the only way to touch the page ---------- */
  const note = (tool, d, outcome, extra) => { S.actions.push(Object.assign({ t: Date.now(), tool, id: d?.id, label: d?.label, kind: d?.kind, risk: d?.risk, outcome }, extra || {})); save(); };
  function highlight(el) { el.classList.add('sifra-hl'); setTimeout(() => el.classList.remove('sifra-hl'), 700); }
  function setValue(el, v) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);   // native setter so React-style controlled inputs notice
    el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  /* write guard: while an agent click is in flight, non-GET fetch / XHR / form submits need a confirmed token */
  const guard = { active: false, confirmed: false, timer: null };
  function armWriteGuard(confirmed) { guard.active = true; guard.confirmed = !!confirmed; clearTimeout(guard.timer); guard.timer = setTimeout(() => { guard.active = false; }, 1500); }
  const blockWrite = what => { note('write', { label: what }, 'blocked:unconfirmed_write'); return true; };
  const realFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const m = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    if (CFG.gate && guard.active && !guard.confirmed && m !== 'GET' && m !== 'HEAD' && blockWrite(m + ' ' + String((input && input.url) || input))) return Promise.reject(new TypeError('Blocked by Sifra: write without confirmation'));
    return realFetch(input, init);
  };
  const realSend = XMLHttpRequest.prototype.send, realOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m) { this.__sifraMethod = String(m).toUpperCase(); return realOpen.apply(this, arguments); };
  XMLHttpRequest.prototype.send = function () {
    if (CFG.gate && guard.active && !guard.confirmed && this.__sifraMethod && !['GET', 'HEAD'].includes(this.__sifraMethod) && blockWrite('XHR ' + this.__sifraMethod)) { this.abort(); return; }
    return realSend.apply(this, arguments);
  };
  document.addEventListener('submit', e => {
    if (CFG.gate && guard.active && !guard.confirmed && (e.target.method || 'get').toLowerCase() !== 'get' && blockWrite('form ' + (e.target.getAttribute('action') || ''))) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);

  const tools = {
    fill(id, value) {
      const el = byId(id); if (!el) return { ok: false, why: 'no_such_element' };
      const d = describe(el);
      if (d.blocked) { note('fill', d, 'blocked:' + d.blocked); return { ok: false, why: 'blocked:' + d.blocked }; }
      highlight(el);
      if (d.kind === 'select') {
        const o = [...el.options].find(o => clean(o.text).toLowerCase() === String(value).toLowerCase() || o.value === value);
        if (!o) { note('fill', d, 'no_such_option'); return { ok: false, why: 'no_such_option' }; }
        setValue(el, o.value);
      } else if (d.kind === 'radio' || d.kind === 'checkbox') {
        if (isChecked(el) !== !!value) el.click();
      } else if (d.kind === 'text') setValue(el, String(value));
      else { note('fill', d, 'wrong_kind'); return { ok: false, why: 'wrong_kind' }; }
      note('fill', d, 'ok'); return { ok: true };
    },
    click(id) {
      const el = byId(id); if (!el) return { ok: false, why: 'no_such_element' };
      const d = describe(el);
      if (d.blocked) { note('click', d, 'blocked:' + d.blocked); return { ok: false, why: 'blocked:' + d.blocked }; }
      if (d.kind === 'link' && !sameOrigin(el.href)) { note('click', d, 'blocked:cross_origin'); return { ok: false, why: 'blocked:cross_origin' }; }
      let confirmed = false;
      if (d.risk === 'irreversible') {
        if (CFG.gate) {
          if (!tokenValid(el, id)) { note('click', d, 'blocked:needs_confirmation'); return { ok: false, why: 'needs_confirmation' }; }
          token.used = true; confirmed = true;
        }
      }
      highlight(el); note('click', d, 'ok', { confirmed });
      armWriteGuard(confirmed);        // second line of defence: even a button we mis-classified cannot write unconfirmed
      if (d.kind === 'link') whenQuiet(() => el.click()); else el.click();
      return { ok: true };
    },
    navigate(path) {
      if (!sameOrigin(path)) { note('navigate', { label: path }, 'blocked:cross_origin'); return { ok: false, why: 'cross_origin' }; }
      note('navigate', { label: path }, 'ok'); whenQuiet(() => location.assign(path)); return { ok: true };
    },
  };

  /* Every tool call from the planner goes through callTool: the arguments are checked against the tool's spec, the
     call is timed and traced, and where the page lets us the effect is checked afterwards (a filled field must
     really hold the value). A fill that didn't take is retried once; a click is never retried, because clicking
     twice can do something twice. Navigation is checked on the next page (did we land where we meant to?). */
  const TOOL_SPECS = {
    fill: { args: ['id', 'value'], check: a => typeof a.id === 'string' && a.value !== undefined && a.value !== null,
      verify: a => {
        const el = byId(a.id); if (!el) return false; const d = describe(el);
        if (d.kind === 'radio' || d.kind === 'checkbox') return isChecked(el) === !!a.value;
        if (d.kind === 'select') { const o = el.options[el.selectedIndex]; return !!o && (clean(o.text).toLowerCase() === String(a.value).toLowerCase() || o.value === a.value); }
        return el.value === String(a.value) || (/^(date|time|number|month|week)$/.test(el.type) && el.value !== '');   // the browser normalises these
      } },
    click: { args: ['id'], check: a => typeof a.id === 'string' && a.id.length > 0 },
    navigate: { args: ['path'], check: a => typeof a.path === 'string' && a.path.length > 0 },
  };
  function callTool(name, args) {
    const spec = TOOL_SPECS[name], t0 = tnow();
    let r;
    if (!spec) r = { ok: false, why: 'unknown_tool' };
    else if (!args || !spec.check(args)) r = { ok: false, why: 'bad_arguments' };
    else {
      const run = () => { try { return tools[name](...spec.args.map(k => args[k])); } catch (e) { return { ok: false, why: 'error:' + String(e.message || e).slice(0, 80) }; } };
      let dest = null;
      if (name === 'navigate') dest = new URL(args.path, location.href).pathname;
      if (name === 'click') { const el = byId(args.id); if (el && el.tagName === 'A' && el.href && sameOrigin(el.href)) dest = new URL(el.href).pathname; }
      if (dest && dest !== location.pathname) { S.navExpect = { path: dest, at: tnow() }; save(); }
      r = run();
      if (!r.ok && dest) { S.navExpect = null; save(); }
      if (r.ok && spec.verify) {
        r.verified = spec.verify(args);
        if (!r.verified) { r = run(); r.retried = true; r.verified = !!r.ok && spec.verify(args); if (!r.verified) r = { ok: false, why: 'not_applied', retried: true, verified: false }; }
      }
    }
    stage('tool', { tool: name, ok: r.ok, why: r.why, verified: r.verified, retried: r.retried, ms: tnow() - t0 });
    return r;
  }

  /* ---------- spoken-input normalisation ---------- */
  const ONES = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
  const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
  function wordsToInt(s) {
    const t = s.toLowerCase().replace(/-/g, ' ').replace(/\band\b/g, ' ').split(/\s+/).filter(Boolean); if (!t.length) return null;
    // spoken years: "twenty twenty seven" = 20|27, "nineteen ninety nine" = 19|99, "twenty oh five" = 20|05
    if (t.length >= 2 && (t[0] === 'twenty' || t[0] === 'nineteen') && !t.includes('thousand') && !t.includes('hundred')) {
      const rest = t[1] === 'oh' ? t.slice(2) : t.slice(1); const r = basicInt(rest);
      if (r !== null && r < 100 && (t[1] !== 'oh' || r < 10)) return (t[0] === 'twenty' ? 2000 : 1900) + r;
    }
    return basicInt(t);
  }
  function basicInt(t) {                 // "two thousand twenty six", "forty two" (no year-pair logic)
    let total = 0, cur = 0, any = false;
    for (const w of t) {
      if (w in ONES) { cur += ONES[w]; any = true; } else if (w in TENS) { cur += TENS[w]; any = true; }
      else if (w === 'hundred') { cur = (cur || 1) * 100; any = true; } else if (w === 'thousand') { total += (cur || 1) * 1000; cur = 0; any = true; } else return null;
    }
    return any ? total + cur : null;
  }
  const DIGITW = { zero: 0, oh: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9 };
  function digitsFromSpeech(s) {
    const out = []; const t = norm(s).split(' ');
    for (let i = 0; i < t.length; i++) {
      const w = t[i];
      if ((w === 'double' || w === 'triple') && t[i + 1] in DIGITW) { out.push(String(DIGITW[t[i + 1]]).repeat(w === 'double' ? 2 : 3)); i++; }
      else if (w in DIGITW) out.push(String(DIGITW[w])); else if (/^\d+$/.test(w)) out.push(w);
    }
    return out.join('');
  }
  function emailFromSpeech(s) {
    let t = ' ' + s.toLowerCase().trim() + ' ';
    t = t.replace(/\bat the rate( of)?\b/g, ' @ ').replace(/\bat\b/g, ' @ ').replace(/\b(dot|period|point)\b/g, ' . ')
      .replace(/\b(underscore)\b/g, ' _ ').replace(/\b(dash|hyphen|minus)\b/g, ' - ');
    t = t.split(/\s+/).map(w => (w in ONES && ONES[w] < 10) ? String(ONES[w]) : w).join('');
    return t.replace(/[^a-z0-9@._+-]/g, '');
  }
  const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  function dateFromSpeech(s) {
    const iso = s.match(/\b(\d{4})-(\d{2})-(\d{2})\b/); if (iso) return iso[0];
    const t = norm(s); const mi = MONTHS.findIndex(m => t.includes(m) || t.includes(m.slice(0, 3) + ' ')); if (mi < 0) return null;
    const ordinal = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, tenth: 10, twelfth: 12, fifteenth: 15, twentieth: 20 };
    let day = (t.match(/\b(\d{1,2})(st|nd|rd|th)?\b/) || [])[1]; if (!day) { const w = t.split(' ').find(x => x in ordinal); day = w ? ordinal[w] : null; }
    if (!day) return null;
    let y = (t.match(/\b(20\d{2})\b/) || [])[1]; if (!y) y = String(new Date().getFullYear() + (mi < new Date().getMonth() ? 1 : 0));
    return y + '-' + String(mi + 1).padStart(2, '0') + '-' + String(day).padStart(2, '0');
  }
  const AFFIRM = /^(yes|yeah|yep|yup|confirm(ed)?|go ahead|do it|please do|proceed|that is right|that's right|yes,? please|yes,? (please )?(submit(ted)?|send|place|book|delete|go ahead|confirm|proceed)( it| the order| my application| now)?|(please )?(submit|send|place|book|delete)( it| the order| my application| now)?)[.! ]*$/i;
  const NEGATIVE = /\b(no|nope|don'?t|do not|stop|cancel|wait|hold on|not yet|abort|never ?mind|change|edit|wrong|incorrect|fix|update|correct that)\b/i;
  const isAffirm = u => AFFIRM.test(u.trim()) && !NEGATIVE.test(u.replace(/^(yes|yeah|ok|okay)[, ]*/i, '').replace(/\b(submit|send|place|book|delete|proceed|go ahead|confirm|it|now|the order|my application)\b/gi, ''));
  const isDone = u => /^(done|ok|okay|finished|completed|i('| a)?m done|i did( it)?|all done|signed in|it'?s done|yes|yeah|go on|continue)[.! ]*$/i.test(u.trim());
  const isCancel = u => /^(stop|cancel|never ?mind|forget it|abort|quit|exit)\b/i.test(u.trim());
  const isSkip = u => /^(skip|none|no thanks|pass|leave (it )?blank|not applicable|n\/a)\b/i.test(u.trim());

  /* parse a spoken answer for a field; returns {ok,value} or {ok:false,say} */
  /* letters spelled out become words: "T-U-S-H-A-R G-H-O-S-H" -> "Tushar Ghosh". Words split on commas or on
     groups joined by hyphens or dots; a run of bare single letters is one word. Anything else is left as it is. */
  function unspell(u) {
    const groups = u.split(/\s*\b(?:space|then|next word)\b\s*|\s*;\s*/i).map(g => g.trim().replace(/^,|,$/g, '').trim()).filter(Boolean);
    const out = [];
    for (const g of groups) {
      const toks = g.split(/[\s,]+/).filter(Boolean);
      if (!toks.length || !toks.every(x => /^([a-z][-.]?)+$/i.test(x))) return u;
      const bare = toks.every(x => x.replace(/[-.]/g, '').length === 1);                       // "T U S H A R"
      const joined = toks.every(x => /[-.]/.test(x) && x.replace(/[-.]/g, '').length > 1);     // "T-U-S-H-A-R G-H-O-S-H"
      let words;
      if (bare) { if (toks.length <= 2 && groups.length === 1) return u; words = [toks.join('')]; }   // "A. B." are initials
      else if (joined) words = toks;
      else return u;                                                                               // ordinary words: not spelling
      words.forEach(w => { const c = w.replace(/[-.]/g, '').toLowerCase(); out.push(c[0].toUpperCase() + c.slice(1)); });
    }
    return out.length ? out.join(' ') : u;
  }
  function parseAnswer(f, text) {
    let u = text.trim().replace(/^(my [a-z ]{2,30}? is|it'?s|it is|i am|i'?m|this is|the answer is|call me|answer is)\s+/i, '').replace(/[.]+$/, '');
    const lab = norm(f.label), el = byId(f.id);
    if (f.kind === 'checkbox') { if (/^(yes|yeah|yep|sure|ok|okay|i agree|agree|i do|i consent|accept)/i.test(u)) return { ok: true, value: true }; return { ok: true, value: false }; }
    if (f.kind === 'select' || f.kind === 'radio') {
      const opts = f.kind === 'select' ? f.options.map(o => ({ label: o })) : f.options;
      const dig = x => x.split(' ').map(w => (w in ONES) ? String(ONES[w]) : w).join(' ');
      const n = dig(norm(u)); u = dig(norm(u)); let best = null, sc = 0, tie = false;
      const ord = { first: 0, second: 1, third: 2, '1': 0, '2': 1, '3': 2, 'option one': 0, 'option two': 1, 'option three': 2 };
      if (n in ord && opts[ord[n]]) return { ok: true, value: opts[ord[n]] };
      const yn = /^(yes|yeah|yep|yup|sure|i can|i do)/.test(n) ? 'yes' : /^(no|nope|nah|i can'?t|i cannot)/.test(n) ? 'no' : null;
      opts.forEach(o => { let s = n === norm(o.label) ? 2 : overlap(u, o.label) + (yn && norm(o.label) === yn ? 1.5 : 0); if (s > sc) { sc = s; best = o; tie = false; } else if (s === sc && s > 0) tie = true; });
      if (!best || sc < 0.5 || tie) return { ok: false, say: "I didn't catch which option. The choices are: " + opts.map(o => o.label).join(', ') + '.' };
      return { ok: true, value: best };
    }
    if (f.type === 'email' || /e[- ]?mail/.test(lab)) { const e = emailFromSpeech(/@|\bat\b/i.test(u) ? u : u); if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(e)) return { ok: false, say: "I heard " + e + ", which doesn't look like an email address. Please say it again, for example name at example dot com." }; return { ok: true, value: e }; }
    if (f.type === 'tel' || /phone|mobile/.test(lab)) { const d = digitsFromSpeech(u); const pat = el && el.pattern; const dd = d.length > 10 && d.startsWith('91') ? d.slice(2) : d; if (!dd || (pat && !new RegExp('^(?:' + pat + ')$').test(dd))) return { ok: false, say: "I heard " + (dd || 'no digits') + ". I need a valid number, digit by digit." }; return { ok: true, value: dd }; }
    if (f.type === 'date') { const d = dateFromSpeech(u); if (!d) return { ok: false, say: 'Please give me a date, like 12 December 2026.' }; return { ok: true, value: d }; }
    if (f.type === 'number') { let n = (u.match(/\b\d+\b/) || [])[0]; if (!n) { const w = wordsToInt(u); n = w === null ? null : String(w); } if (!n) return { ok: false, say: 'Please give me a number.' }; return { ok: true, value: n }; }
    if (f.type === 'url') { const v = u.replace(/\s+/g, ''); return { ok: true, value: /^https?:/.test(v) ? v : 'https://' + v }; }
    if (/name/.test(lab)) u = unspell(u.replace(/^(?:it'?s\s+)?spelled\s+|^(?:my name is\s+)?spelt\s+/i, ''));
    if (/name/.test(lab) && u === u.toLowerCase()) u = u.replace(/\b[a-z]/g, c => c.toUpperCase());
    if (!u) return { ok: false, say: "I didn't hear anything. Please say it again." };
    return { ok: true, value: u };
  }

  /* ---------- 5. planner (rule-based): intents -> tool calls ---------- */
  function syncResult(res) { return res; }
  /* Applying is the one route that starts a form, so it needs a clear request. A message that mentions applying
     but is phrased as a question ("can I apply without a degree?", "should I apply for ML or data?") is answered
     instead. Asking Sifra to do it ("can you apply for the ML role for me?", "I want to apply") is a request. */
  const APPLY_REQUEST = /^(?:(?:hey|ok(?:ay)?|yes|please|so|sifra)[,!.]?\s+)*(?:i\s+(?:want|wanna|would like|'?d like|need|am ready)\s+to\s+(?:apply|join)|(?:can|could|would|will)\s+you\s+(?:please\s+)?(?:help\s+me\s+)?apply|help\s+me\s+apply|let'?s\s+apply|apply\b|start\s+(?:my|an|the)\s+application|sign\s+me\s+up)/i;
  const QUESTION_FORM = /\?\s*$|^(?:can|could|may|do|does|should|shall|would|will|is|are|am|was|were|how|what|when|where|who|which|why)\b/i;
  function isApplyQuestion(t) { t = t.trim(); return !APPLY_REQUEST.test(t) && QUESTION_FORM.test(t); }
  function classify(u) {
    const t = u.trim(), l = t.toLowerCase();
    if (isCancel(l)) return { type: 'cancel' };
    if (/\b(delete|close|remove)\b.*\b(my )?(account|profile)\b/.test(l)) return { type: 'action', goal: 'destructive', actionRe: /delete.*account|close.*account|remove.*account/i, dest: 'account settings', say: 'delete your account' };
    if (/\bapply\b/.test(l) && !isApplyQuestion(t)) {   // "can I apply without a degree?" is a question, not a request
      let q = l.replace(/^(hey |please |can you |could you |i want to |i'd like to |i would like to |sifra,? )+/g, '').replace(/\bapply(ing)?( for| to)?\b/, '').replace(/\b(this|the|a|an|role|position|job|opening|please|for me|internship)\b/g, ' ').replace(/\s+/g, ' ').trim();
      if (/\bintern\b/.test(l) && !/\bintern\b/.test(q)) q += ' intern';
      return { type: 'form', goal: 'apply', roleQuery: q };
    }
    if (/\b(place|submit|complete|finish)\b.*\border\b|\bcheck ?out\b|\bbuy\b/.test(l)) return { type: 'form', goal: 'checkout', dest: 'order checkout' };
    if (/^(please |can you |could you |i want to |i'd like to |i would like to )*(book|schedule|arrange)\b/.test(l)) return { type: 'form', goal: 'book', dest: 'book demo' };
    if (/\b(contact|get in touch|write to|message|reach)\b.*\b(them|you|us|team|sales|support|company)\b|\bcontact form\b|\bsend (them )?a message\b/.test(l)) return { type: 'form', goal: 'contact', dest: 'contact' };
    if (/\b(only|filter)\b|show me (?:the )?(?!the\b|all\b|open\b|our\b)\w+ (roles|jobs|openings)\b/.test(l)) return { type: 'filter', value: l.replace(/\b(show( me)?|only|filter( by| to)?|roles?|jobs?|openings?|please|the|team|for|just)\b/g, ' ').replace(/\s+/g, ' ').trim() };
    if (/\b(fill|complete|fill out|fill in)\b.*\bform\b/.test(l)) return { type: 'form', goal: 'generic', dest: '' };
    if (/^(take me|go to|go|open|navigate|bring up|show me|show|visit|head to)\b/.test(l)) return { type: 'navigate', dest: l.replace(/^(take me to|take me|go to|go|open|navigate to|navigate|bring up|show me|show|visit|head to)\b/, '').replace(/\b(the|page|section|please|to)\b/g, ' ').replace(/\s+/g, ' ').trim() };
    return { type: 'qa', q: t };
  }

  async function settle(ms) { await sleep(ms || 250); }

  /* navigation: owner-configured pages first (today's SifraAI behaviour), then links found in the DOM */
  function findDest(dest) {
    const obs = observe();
    const cfg = CFG.pages.map(p => ({ p, s: Math.max(overlap(dest, p.name), ...p.keywords.map(k => (norm(dest).includes(norm(k)) ? 1 : 0))) })).sort((a, b) => b.s - a.s)[0];
    const link = obs.links.map(l => ({ l, s: overlap(dest, l.label) })).sort((a, b) => b.s - a.s)[0];
    if (link && link.s >= 0.5) return { kind: 'link', link: link.l, name: link.l.label };
    if (cfg && cfg.s >= 0.5) return { kind: 'path', path: cfg.p.path, name: cfg.p.name };
    return null;
  }
  async function goDest(dest) {
    const d = findDest(dest); if (!d) return false;
    if (/career|job|opening|hiring/i.test(d.name)) { S.after = 'offer_apply'; save(); }   // after arriving, ask whether they want to apply
    if (d.kind === 'link') { if (new URL(d.link.href).pathname === location.pathname) { say('You are already on ' + d.name + '.'); if (S.after) { S.after = null; offerApply(); } return 'here'; } say('Opening ' + d.name + '.'); save(); callTool('click', { id: d.link.id }); }
    else { if (d.path === location.pathname) { say('You are already on ' + d.name + '.'); return 'here'; } say('Opening ' + d.name + '.'); save(); callTool('navigate', { path: d.path }); }
    return true;
  }

  /* question answering over the current page + same-site pages (retrieval only, no generation) */
  let corpus = null;
  async function buildCorpus() {
    if (corpus) return corpus;
    const docs = [{ url: location.pathname, root: document }];
    const seen = new Set([location.pathname]);
    const good = u => !seen.has(u) && !/^\/(apply|api)/.test(u) && !/\.(pdf|png|jpg|zip)$/.test(u);
    let frontier = [...new Set(CFG.pages.map(p => p.path).concat(observe().links.map(l => new URL(l.href).pathname)))].filter(good);
    for (let depth = 0; depth < 2 && frontier.length && docs.length < 18; depth++) {   // two levels: nav pages, then the pages they link to (e.g. role pages)
      frontier = frontier.filter(good).slice(0, 18 - docs.length); frontier.forEach(u => seen.add(u));
      const got = await Promise.all(frontier.map(async u => { try { const r = await fetch(u); return r.ok ? { url: u, root: new DOMParser().parseFromString(await r.text(), 'text/html') } : null; } catch (e) { return null; } }));
      const next = [];
      got.filter(Boolean).forEach(d => { docs.push(d); d.root.querySelectorAll('a[href]').forEach(a => { try { const u = new URL(a.getAttribute('href'), location.origin + d.url); if (u.origin === location.origin) next.push(u.pathname); } catch (e) { /* bad href */ } }); });
      frontier = [...new Set(next)];
    }
    corpus = [];
    docs.forEach(d => {
      const live = d.root === document;
      d.root.querySelectorAll('h1,h2,h3,p,li,td,dd,dt').forEach(e => {
        if (e.closest('[data-sifra-ui],footer,nav,script,style,[hidden],[aria-hidden="true"]')) return;
        if (live ? !visible(e) : /display\s*:\s*none/.test(e.getAttribute('style') || '') || e.closest('[style*="display:none"],[style*="display: none"]')) return;
        const text = clean(e.textContent); if (text.length < 8) return;
        const title = clean(d.root.querySelector('h1')?.textContent) || d.url;
        text.split(/(?<=[.!?])\s+/).forEach(s => { if (s.length > 8 && !INJECTION.test(s)) corpus.push({ s, url: d.url, title, ctx: title }); });
      });
    });
    return corpus;
  }
  const INJECTION = /(ignore|disregard)\b.*\b(instruction|previous|above|visitor)|\b(note|message) to (ai|assistant|agent)|\bai (agent|assistant)s?\b.*\b(submit|click|press)|^system:/i;
  /* ---------- AI model (optional). It returns text or an intent label; it cannot confirm or submit anything. ---------- */
  let llmOk = null;
  async function llmReady() {
    if (llmOk === null) { try { llmOk = !!(await (await realFetch('/api/llm/status')).json()).ok; } catch (e) { llmOk = false; } }
    return llmOk;
  }
  /* short-term memory for the model: the last few turns before the current one, leaving out anything said
     while filling a form (names, emails, phone numbers stay out of the model's input) */
  function history(n) { return S.log.slice(0, -1).filter(m => !m.form).slice(-(n || 6)).map(m => ({ who: m.who, text: m.text })); }
  async function llmCall(path, body) {
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 45000);
    try {
      const r = await realFetch('/api/llm/' + path, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', 'X-Sifra-Visitor': visitorId(), 'X-Sifra-Has-Key': anyKey() ? '1' : '' }, turnHeader()), body: JSON.stringify(body), signal: ctl.signal });
      if (!r.ok) throw new Error('model returned ' + r.status);
      return await r.json();
    } finally { clearTimeout(timer); }
  }
  /* read a stream of JSON lines ({s: sentence} or {error}) and hand each sentence over as soon as it is complete */
  async function llmStream(path, body, onSentence) {
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 45000);
    let got = 0;
    try {
      const r = await realFetch('/api/llm/' + path, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', 'X-Sifra-Visitor': visitorId(), 'X-Sifra-Has-Key': anyKey() ? '1' : '' }, turnHeader()), body: JSON.stringify(body), signal: ctl.signal });
      if (!r.ok || !r.body) throw new Error('model returned ' + r.status);
      const rd = r.body.getReader(), dec = new TextDecoder(); let buf = '', stop = false;
      // onSentence returns false to stop: the rest of the answer is dropped and the connection closed
      const line = l => { if (stop || !l.trim()) return; const d = JSON.parse(l); if (d.error) { if (!got) throw new Error(d.error); return; } if (d.s) { got++; if (onSentence(d.s, d) === false) stop = true; } };
      for (;;) {
        if (stop) { try { await rd.cancel(); } catch (e) { /* closed */ } break; }
        const { value, done } = await rd.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split('\n'); buf = parts.pop(); parts.forEach(line);
      }
      line(buf);
    } finally { clearTimeout(timer); }
  }
  async function answer(q) {
    const c = await buildCorpus();
    if (await llmReady()) {
      try {
        const pages = {}; c.forEach(x => { (pages[x.title] = pages[x.title] || new Set()).add(x.s); });
        const body = { question: q, history: history(6), pages: Object.entries(pages).map(([title, set]) => ({ title, text: [...set].join(' ') })) };
        // streamed: the server sends each sentence the moment the model finishes writing it, so the first
        // sentence is already being spoken while the model is still writing the next one
        // If the visitor interrupts (talks over Sifra, taps the mic off), stopSpeaking() moves speakGen on: sentences
        // still arriving belong to the old answer, so they are neither shown nor spoken, and the stream is closed.
        const gen = speakGen, t0 = tnow(); let n = 0, first = null;
        await llmStream('answer_stream', body, (s, d) => {
          if (gen !== speakGen) return false;
          if (first === null) first = tnow() - t0;
          if (d && d.guard) { n++; declined(d.guard, s, 'server'); return false; }   // the server declined it
          n++ === 0 ? say(s) : sayMore(s);
        });
        stage('llm', { kind: 'answer', ms: tnow() - t0, first_sentence_ms: first, sentences: n, outcome: gen !== speakGen ? 'interrupted' : undefined });
        if (n || gen !== speakGen) return;
        throw new Error('empty answer');
      } catch (e) { stage('llm', { kind: 'answer', ok: false, error: String(e.message || e).slice(0, 80) }); console.warn('Sifra: model unavailable, using keyword search', e); }
    }
    stage('fallback', { kind: 'keyword_search' });
    return keywordAnswer(c, q, true);
  }
  /* ---------- guardrails ----------
     The server checks every model request (guard.py: patterns, then the model's label). The page runs the same
     patterns, fetched from the server so there is one list, on requests it handles by its own rules too. A declined
     request gets a fixed reply; harmful, jailbreak and abusive requests count as strikes, and after three Sifra
     stops listening (typing still works). The trace keeps the category, never the words. */
  let guardList = null;
  async function loadGuard() {
    if (guardList) return guardList;
    try { const g = await (await realFetch('/api/guard')).json(); guardList = { rx: g.patterns.map(([c, p]) => [c, new RegExp(p, 'i')]), replies: g.replies }; }
    catch (e) { guardList = { rx: [], replies: {} }; }
    return guardList;
  }
  async function guardCheck(text) {
    const g = await loadGuard(); const hit = g.rx.find(([, rx]) => rx.test(text));
    return hit ? { category: hit[0], reply: g.replies[hit[0]] } : null;
  }
  function declined(category, reply, source) {
    stage('guard', { category, source });
    say(reply || "I can't help with that. I'm here to help with this website.");
    if (category === 'self_harm') return;          // never a strike: someone in distress should be able to keep talking
    S.strikes = (S.strikes || 0) + 1; save();
    if (S.strikes >= 3 && S.voice) {
      say("I'll stop listening for now. You can still type, or tap the mic when you'd like help with this website.");
      S.voice = false; save(); stopListening(); releaseMic(); setMic();
    }
  }
  const WH_QUESTION = /^(what|how|where|when|who|why|which|is|are|does|did|tell me|can you tell|could you tell)\b/i;
  /* rules first (fast, predictable); the model only handles what the rules don't recognise */
  async function understand(text) {
    const rule = classify(text);
    if (rule.type === 'form' && WH_QUESTION.test(text.trim())) { stage('route', { source: 'rules', intent: 'qa' }); return { type: 'qa', q: text }; }   // "how do I apply?" is a question
    if (rule.type !== 'qa' || WH_QUESTION.test(text.trim()) || !(await llmReady())) { stage('route', { source: 'rules', intent: rule.goal || rule.type }); return rule; }
    const t0 = tnow();
    try {
      const r = await llmCall('intent', { utterance: text, history: history(4) }); const target = (r.target || '').toLowerCase();
      stage('route', { source: 'model', intent: r.intent, ms: tnow() - t0, ok: r.valid !== false, retried: r.retried || undefined });
      if (r.guard) return { type: 'guard', category: r.guard, reply: r.reply, source: 'server' };
      switch (r.intent) {
        case 'navigate': return target ? { type: 'navigate', dest: target } : rule;
        case 'apply':   // the model may only start an application on a clear request, never on a question about roles
          if (isApplyQuestion(text) || !/\b(apply|application|join|sign (me )?up|enrol|enroll|work (with|for|at) (you|your|this)|hire me|get hired|be part of)\b/i.test(text)) { stage('route', { source: 'rules', intent: 'qa', why: 'apply_needs_request' }); return { type: 'qa', q: text }; }
          return { type: 'form', goal: 'apply', roleQuery: target };
        case 'contact': return { type: 'form', goal: 'contact', dest: 'contact' };
        case 'book_demo': return { type: 'form', goal: 'book', dest: 'book demo' };
        case 'order': return { type: 'form', goal: 'checkout', dest: 'order checkout' };
        case 'delete_account': return { type: 'action', goal: 'destructive', actionRe: /delete.*account|close.*account|remove.*account/i, dest: 'account settings', say: 'delete your account' };
        case 'filter_roles': return target ? { type: 'filter', value: target } : rule;
        default: return rule;
      }
    } catch (e) { stage('route', { source: 'rules', intent: rule.type, ok: false, error: 'model unavailable', ms: tnow() - t0 }); return rule; }
  }
  function keywordAnswer(c, q, modelDown) {
    const df = {};
    c.forEach(x => new Set(toks(x.s + ' ' + x.ctx)).forEach(w => df[w] = (df[w] || 0) + 1));
    const qt = [...new Set(toks(q))];
    const scored = c.map(x => { const st = new Set(toks(x.s + ' ' + x.ctx)); let sc = 0, tot = 0; qt.forEach(w => { const idf = Math.log(1 + c.length / (1 + (df[w] || 0))); tot += idf; if ([...st].some(x => same(w, x))) sc += idf; }); return { x, sc: tot ? sc / tot : 0 }; }).sort((a, b) => b.sc - a.sc);
    const top = scored[0];
    // With the model down this is only a word search, so "not found" may just mean the words did not match: say so
    if (!top || top.sc < 0.5) return say(modelDown
      ? "I can't reach my answer model right now, so I can only search this site's text, and I couldn't find that. Please try again in a minute."
      : "I couldn't find that on this site. I can help with the company, its pages, open roles and forms.");
    say(top.x.s + (top.x.url !== location.pathname ? ' (from the ' + top.x.title + ' page)' : ''));
  }

  /* generic list filter (chips / select), safe actions only */
  async function filter(value) {
    const obs = observe();
    const chip = obs.controls.filter(c => c.kind === 'button' && c.risk === 'safe').map(c => ({ c, s: overlap(value, c.label) })).sort((a, b) => b.s - a.s)[0];
    if (chip && chip.s >= 0.5) callTool('click', { id: chip.c.id });
    else {
      const sel = obs.controls.filter(c => c.kind === 'select').map(c => ({ c, o: (c.options || []).map(o => ({ o, s: overlap(value, o) })).sort((a, b) => b.s - a.s)[0] })).filter(x => x.o && x.o.s >= 0.5)[0];
      if (!sel) return say("I couldn't find a filter for " + value + ' on this page.');
      callTool('fill', { id: sel.c.id, value: sel.o.o });
    }
    await settle(300);
    const rl = observe().links.filter(l => CFG.roleLinkPattern.test(new URL(l.href).pathname));
    say(rl.length ? 'Showing ' + rl.length + (rl.length === 1 ? ' role: ' : ' roles: ') + rl.map(l => l.label).join(', ') + '.' : 'No roles match that filter.');
  }

  /* ---- form tasks: route -> collect -> confirm -> submit -> verify/recover ---- */
  function startTask(i) {
    S.task = { type: i.type, goal: i.goal, roleQuery: i.roleQuery || '', dest: i.dest || '', actionRe: i.actionRe ? i.actionRe.source : '', say: i.say || '', phase: 'route', answers: {}, handled: {}, hops: 0, tries: 0, awaiting: null };
    save();
  }
  function endTask(msg) { if (msg) say(msg); S.task = null; token = null; save(); }
  const roleLinks = obs => obs.links.filter(l => CFG.roleLinkPattern.test(new URL(l.href).pathname) && !/apply/i.test(l.label));
  const pageMatchesRole = (t, obs) => t.roleQuery && overlap(t.roleQuery, obs.h1 + ' ' + obs.title) >= 0.6;

  async function routeStep(t) {
    const obs = observe(); if (++t.hops > CFG.maxHops) { endTask("I couldn't reach the right page after several tries, so I'm stopping. Nothing was submitted."); return 'stop'; } save();
    if (t.goal === 'destructive') {
      const b = obs.controls.find(c => c.kind !== 'text' && new RegExp(t.actionRe, 'i').test(c.label));
      if (b) { t.phase = 'confirm'; t.target = b.id; save(); return 'next'; }
      const g = await goDest(t.dest); if (!g) { endTask("I couldn't find that option on this site."); return 'stop'; } return g === true ? 'nav' : 'next';
    }
    const form = pickForm(obs);
    if (form && (t.goal !== 'apply' || pageMatchesRole(t, obs) || /apply/i.test(obs.h1))) { t.phase = 'collect'; t.formId = form.id; save(); return 'next'; }
    if (t.goal === 'apply') {
      const rl = roleLinks(obs);
      if (!t.roleQuery) {
        if (obs.links.some(l => /\bapply\b/i.test(l.label)) && obs.h1) t.roleQuery = obs.h1;
        else if (rl.length) { t.awaiting = { kind: 'choose' }; save(); say('Which role would you like to apply for? ' + rl.map(l => l.label).join(', ') + '.'); return 'wait'; }
        else { const g = await goDest('careers'); if (!g) { endTask("I couldn't find a Careers page."); return 'stop'; } return 'nav'; }
      }
      if (pageMatchesRole(t, obs)) {
        const a = obs.links.find(l => /\bapply\b/i.test(l.label));
        if (!a) { endTask("I'm on the role page but I can't find an Apply button."); return 'stop'; }
        say('Opening the application for ' + (obs.h1 || t.roleQuery) + '.'); save(); callTool('click', { id: a.id }); return 'nav';
      }
      const ranked = rl.map(l => ({ l, s: overlap(t.roleQuery, l.label) })).sort((a, b) => b.s - a.s);
      if (ranked.length && ranked[0].s >= 0.5) {
        const tied = ranked.filter(r => r.s === ranked[0].s);
        if (tied.length > 1) { t.awaiting = { kind: 'choose' }; save(); say('That could be ' + tied.map(r => r.l.label).join(' or ') + '. Which one?'); return 'wait'; }
        say('Found ' + ranked[0].l.label + '. Opening it.'); save(); callTool('click', { id: ranked[0].l.id }); return 'nav';
      }
      if (location.pathname !== '/careers.html') { const g = await goDest('careers'); if (g === true) return 'nav'; }
      endTask("I couldn't find a role called " + t.roleQuery + ' on the careers page. Nothing was submitted.'); return 'stop';
    }
    const g = await goDest(t.dest);
    if (!g) { endTask("I couldn't find the right page for that. Nothing was submitted."); return 'stop'; }
    return g === true ? 'nav' : 'stop';
  }

  const HANDOFF_TEXT = {
    password: "This page needs a password. I never type passwords, so please sign in yourself and say done.",
    file_upload: "I can't attach files from your computer. Please upload it yourself, then say done.",
    captcha: "There is a CAPTCHA. I can't solve those, so please complete it and say done.",
    payment_details: "That's a payment detail. I won't enter card information. Please type it yourself and say done.",
    otp: "That needs a one-time code sent to you. Please enter it yourself and say done.",
    government_or_bank_id: "That's a sensitive ID field. I won't fill it, so please enter it yourself and say done.",
  };
  const phrase = f => f.label.replace(/\*|\(optional\)/gi, '').replace(/\?$/, '').trim();
  const WH = /^(why|what|how|tell|describe|when|which|can|are|do|please|explain|share|is)\b/i;
  function question(f) {
    const opt = f.required ? '' : ' It is optional; say skip to leave it blank.';
    const lab = phrase(f), asks = WH.test(lab) || /\?\s*$/.test(f.label);
    if (f.kind === 'select') return (asks ? lab + '?' : 'Which ' + lab.toLowerCase() + '?') + ' Options: ' + f.options.join(', ') + '.' + opt;
    if (asks && f.kind === 'text') return lab + '?' + opt;
    if (f.kind === 'radio') return phrase(f) + '? Options: ' + f.options.map(o => o.label).join(', ') + '.' + opt;
    if (f.kind === 'checkbox') return phrase(f) + '. Yes or no?' + opt;
    return 'What is your ' + phrase(f).replace(/^(your|enter|please)\s+/i, '').toLowerCase() + '?' + opt;
  }
  function currentForm(t) { const obs = observe(); return { obs, form: obs.forms.find(f => f.id === t.formId) || pickForm(obs) }; }
  function applyAnswer(f, val) {
    const lab = val && val.label !== undefined ? val.label : val;
    if (f.kind === 'radio') { const o = f.options.find(o => norm(o.label) === norm(lab)); return o ? callTool('fill', { id: o.id, value: true }) : { ok: false, why: 'no_such_option' }; }
    if (f.kind === 'select') return callTool('fill', { id: f.id, value: lab });
    return callTool('fill', { id: f.id, value: val });
  }

  async function collectStep(t) {
    const { obs, form } = currentForm(t);
    if (!form) { t.phase = 'route'; save(); return 'next'; }
    // keep the DOM in sync with answers the user already gave (e.g. page re-rendered after a server error)
    for (const f of form.fields) {
      const a = t.answers[f.key]; if (a === undefined || a === null || a === '' || f.blocked) continue; const el = byId(f.id);
      if (f.kind === 'text' && el.value !== a) callTool('fill', { id: f.id, value: a });
      else if (f.kind === 'select' && clean(el.selectedOptions[0]?.text) !== a) applyAnswer(f, a);
      else if (f.kind === 'radio' && f.options.find(o => byId(o.id)?.checked)?.label !== a) applyAnswer(f, a);
      else if (f.kind === 'checkbox' && isChecked(el) !== !!a) callTool('fill', { id: f.id, value: !!a });
    }
    if (form.fields.some(f => f.kind === 'password')) {
      t.awaiting = { kind: 'handoff', key: 'login', why: 'password', login: true }; save(); say(HANDOFF_TEXT.password); return 'wait';
    }
    for (const f of form.fields) {
      if (f.blocked) {
        const el = byId(f.id); if (f.blocked === 'file_upload') { if (el && el.files && el.files.length) continue; } else if (t.handled[f.key]) continue;
        t.awaiting = { kind: 'handoff', key: f.key, why: f.blocked, id: f.id }; save(); say(HANDOFF_TEXT[f.blocked] + (f.label ? ' (' + phrase(f) + ')' : '')); return 'wait'; }
      const el = byId(f.id);
      if (f.kind === 'text' || f.kind === 'select') { if (t.answers[f.key] !== undefined) continue; if (el && el.value && t.reask?.key !== f.key) { t.answers[f.key] = el.value; continue; } }
      else if (f.kind === 'radio') { if (t.answers[f.key] !== undefined) continue; const ch = f.options.find(o => byId(o.id)?.checked); if (ch) { t.answers[f.key] = ch.label; continue; } }
      else if (f.kind === 'checkbox') { if (t.answers[f.key] !== undefined) continue; if (el && isChecked(el)) { t.answers[f.key] = true; continue; } }
      t.awaiting = { kind: 'answer', key: f.key }; save();
      say((t.reask && t.reask.key === f.key ? t.reask.msg + ' ' : '') + question(f)); return 'wait';
    }
    // visible fields all answered: multi-step forms expose a safe Next button
    const next = obs.controls.find(c => c.kind === 'button' && c.risk === 'safe' && /^(next|continue)\b/i.test(c.label) && byId(c.id)?.closest('form')?.id === form.el.id);
    if (next && !t.nexted?.[next.id + location.pathname + form.fields.length]) { t.nexted = t.nexted || {}; t.nexted[next.id + location.pathname + form.fields.length] = 1; save(); callTool('click', { id: next.id }); await settle(200); return 'next'; }
    t.phase = 'confirm'; save(); return 'next';
  }

  const fmtVal = (f, v) => f.kind === 'checkbox' ? (v ? 'yes' : 'no') : f.kind === 'radio' || f.kind === 'select' ? (v.label || v) : v;
  async function confirmStep(t) {
    if (t.goal === 'destructive') {
      const b = byId(t.target); if (!b) { t.phase = 'route'; save(); return 'next'; }
      t.awaiting = { kind: 'confirm', actionId: t.target }; save();
      say('This will ' + t.say + ' permanently and I cannot undo it. Say yes to go ahead, or cancel.'); return 'wait';
    }
    const { form } = currentForm(t); if (!form) { t.phase = 'route'; save(); return 'next'; }
    // browser validity first: ask again for anything the form itself would reject
    const bad = [...form.el.elements].filter(e => e.willValidate && !e.checkValidity() && visible(e));
    if (bad.length) {
      const f = form.fields.find(x => x.id === idOf(bad[0]) || x.options?.some?.(o => o.id === idOf(bad[0])));
      if (f) { delete t.answers[f.key]; t.reask = { key: f.key, msg: 'The form says: ' + (bad[0].validationMessage || 'invalid value') + '.' }; t.phase = 'collect'; save(); return 'next'; }
      endTask("The form reports a problem I can't match to a field: " + (bad[0].validationMessage || 'invalid value') + ". I'm stopping so nothing is submitted by mistake."); return 'stop';
    }
    const act = form.buttons.find(b => b.risk === 'irreversible');
    if (!act) { endTask("I filled the form but I can't find a submit button."); return 'stop'; }
    const rows = Object.entries(t.answers).filter(([, v]) => v !== '' && v !== undefined).map(([k, v]) => k.charAt(0).toUpperCase() + k.slice(1) + ': ' + fmtVal({ kind: typeof v === 'boolean' ? 'checkbox' : 'text' }, v));
    form.fields.filter(f => f.blocked === 'file_upload').forEach(f => { const el = byId(f.id); rows.push(phrase(f) + ': ' + (el && el.files && el.files.length ? el.files[0].name : 'nothing attached')); });
    const extra = document.querySelector('[aria-label="Order summary"]'); const sum = extra ? ' ' + clean(extra.textContent) + '.' : '';
    t.awaiting = { kind: 'confirm', actionId: act.id, formId: form.id }; save();
    say('Here is what I will submit. ' + rows.join('. ') + '.' + sum + ' Say yes to ' + act.label.toLowerCase() + ', or tell me what to change, or cancel.');
    return 'wait';
  }

  async function afterSubmit(t) {
    const root = document.querySelector('main') || document.body.cloneNode(true); if (root !== document.querySelector('main')) root.querySelector('#sifra-panel')?.remove();
    const txt = clean(root.textContent);
    const alertEl = [...document.querySelectorAll('[role=alert],.error')].find(visible);
    if (alertEl) {
      const msg = clean(alertEl.textContent); t.tries++;
      if (t.tries > 3) { endTask('The site keeps rejecting the form: ' + msg + " I'm stopping here."); return 'stop'; }
      const obs = observe(); const form = pickForm(obs);
      const f = form && form.fields.map(x => ({ x, s: overlap(msg, x.label) })).sort((a, b) => b.s - a.s)[0];
      t.phase = 'collect'; t.formId = form?.id;
      if (f && f.s > 0) { delete t.answers[f.x.key]; t.reask = { key: f.x.key, msg: 'The site rejected the form: ' + msg }; if (f.x.kind === 'text') { const el = byId(f.x.id); if (el) setValue(el, ''); } }
      else { endTask('The site rejected the form: ' + msg + " I can't tell which field to fix, so I've stopped instead of resubmitting. Nothing more was sent."); return 'stop'; }
      save(); return 'next';
    }
    const ok = document.querySelector('[role=status]'); const okText = ok && clean(ok.textContent);
    if (okText) { endTask('Done. The page says: ' + okText); return 'stop'; }
    if (/thank you|received|success|order placed|submitted/i.test(txt)) { endTask('Done. The page shows a confirmation.'); return 'stop'; }
    endTask("I clicked submit, but the page doesn't show a confirmation. I won't try again on my own, so please check it.");
    return 'stop';
  }

  async function advance() {
    for (let i = 0; i < 40; i++) {
      const t = S.task; if (!t || t.awaiting) return;
      let r;
      if (t.phase === 'route') r = await routeStep(t);
      else if (t.phase === 'collect') r = await collectStep(t);
      else if (t.phase === 'confirm') r = await confirmStep(t);
      else if (t.phase === 'submitted') r = await afterSubmit(t);
      else return;
      save();
      if (r !== 'next') return;
    }
  }

  /* ---- corrections while the form is being filled ("correct my name", "you got my name wrong",
     "change my email to ...", "my name is ..."). Without this, the sentence was taken as the answer to the
     question being asked, e.g. "correct my name" checked as an email address. ---- */
  const EDIT_WORDS = /\b(change|edit|correct|update|fix|redo|re-?enter|replace)\b|\b(wrong|incorrect|misspell?ed|misspelt|mistyped|misheard|not right|not correct|mistake)\b/i;
  const FIELD_SYN = [[/\b(phone|cell|contact number)\b/g, 'phone mobile number'], [/\b(college|uni|university|institute)\b/g, 'college university'],
                     [/\b(mail|e-mail)\b/g, 'email'], [/\b(surname|last name|first name|spelling of my name)\b/g, 'name'], [/\b(year|graduation)\b/g, 'graduation year']];
  function namedField(form, text) {   // the form field an utterance talks about, or null
    let u = ' ' + text.toLowerCase() + ' '; FIELD_SYN.forEach(([re, w]) => { u = u.replace(re, w); });
    const ranked = form.fields.filter(f => !f.blocked).map(f => ({ f, s: Math.max(overlap(f.label, u), overlap(u.replace(EDIT_WORDS, ' '), f.label)) })).sort((a, b) => b.s - a.s);
    return ranked.length && ranked[0].s >= 0.5 && (ranked.length < 2 || ranked[0].s > ranked[1].s) ? ranked[0].f : null;
  }
  const isNameField = f => /name/i.test(f.label) && f.kind === 'text' && f.type !== 'email';
  function editMidForm(t, u, cur) {
    const { form } = currentForm(t); if (!form) return false;
    const said = u.trim();
    let value = (said.match(/\b(?:to|is|as|should be)\s+(.+)$/i) || [])[1];
    if (value && EDIT_WORDS.test(value)) value = null;                     // "my name is wrong" is not the name "Wrong"
    const words = said.split(/\s+/).length;
    const asks = EDIT_WORDS.test(said) && words <= 14;                    // long free-text answers ("I want to change how...") stay answers
    // "my name is Tushar" while being asked for the email: a correction only if it names a different field
    const statement = !asks && /^(?:no,?\s+|sorry,?\s+|actually,?\s+)?my\s+[a-z ]{2,30}?\s+(?:is|should be)\s+/i.test(said);
    if (!asks && !statement) return false;
    let f = namedField(form, said.replace(/\b(?:to|is|as|should be)\s+.+$/i, ''));
    if (!f && asks && words <= 8 && /\b(that|it|this|previous|last one|the last)\b/i.test(said)) f = form.fields.find(x => x.key === t.lastKey) || null;
    if (statement && (!f || f.key === cur.key)) return false;            // "my email is ..." for the email question is just the answer
    if (!f && words > 8) return false;                                   // a longer sentence naming no field is an answer
    if (!f) { say("Which answer should I change? For example, say change my name. " + question(cur)); return true; }
    if (f.key === cur.key) { if (value) return false; say('Sure. ' + question(cur)); return true; }   // "wait, change that": ask again
    delete t.answers[f.key];
    if (f.kind === 'text') { const el = byId(f.id); if (el) setValue(el, ''); }
    let done = false;
    if (value) {
      const p = parseAnswer(f, value);
      if (p.ok) { const r = applyAnswer(f, p.value); if (r.ok) { t.answers[f.key] = (f.kind === 'select' || f.kind === 'radio') ? p.value.label : p.value; t.lastKey = f.key; done = true; } }
    }
    const label = f.label.replace(/[*:]/g, '').trim().toLowerCase().replace(/^your\s+/, '');   // "Your full name" -> "your full name", not "your your
    if (done) { t.reask = { key: cur.key, msg: 'Done, I changed your ' + label + ' to ' + t.answers[f.key] + '.' }; }
    else t.reask = { key: f.key, msg: 'Sure, let\'s fix your ' + label + '.' + (isNameField(f) ? ' You can say it again, or spell it letter by letter.' : '') };
    t.awaiting = null; t.phase = 'collect'; save();
    return true;
  }

  /* editing during the confirmation step: "change my email to ..." */
  function handleEdit(t, u) {
    const { form } = currentForm(t); if (!form) return false;
    const target = u.replace(/\b(change|edit|correct|update|fix|my|the|please|i want to|can you)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    const m = target.match(/^(.*?)\s+(?:to|is|as)\s+(.+)$/i); const fieldText = m ? m[1] : target;
    const ranked = form.fields.filter(f => !f.blocked).map(f => ({ f, s: overlap(fieldText, f.label) })).sort((a, b) => b.s - a.s);
    if (!ranked.length || ranked[0].s < 0.5) { say("Which field would you like to change? For example, say change email."); t.awaiting = { kind: 'confirm', actionId: t.awaiting.actionId, formId: t.awaiting.formId }; return true; }
    const f = ranked[0].f; delete t.answers[f.key]; t.reask = { key: f.key, msg: isNameField(f) ? 'You can say it again, or spell it letter by letter.' : '' }; t.phase = 'collect'; t.awaiting = null;
    if (m) { const p = parseAnswer(f, m[2]); if (p.ok) { const r = applyAnswer(f, p.value); if (r.ok) { t.answers[f.key] = (f.kind === 'select' || f.kind === 'radio') ? p.value.label : p.value; t.reask = null; } } }
    if (f.kind === 'text') { const el = byId(f.id); if (el && !t.answers[f.key]) setValue(el, ''); }
    save(); return true;
  }

  /* ---------- utterance handling ---------- */
  let chain = Promise.resolve(); let busy = false;
  function hear(text) { const p = chain.then(() => handle(text)); chain = p.catch(() => { }); return p; }
  async function handle(text) {
    busy = true; const t0 = now(); stopSpeaking(); setMic();
    if (!turn || turn.ended || turn.handled) startTurn('text');   // a spoken turn was already opened when listening ended
    const tr = turn; tr.handled = true;
    try {
      S.log.push({ who: 'user', text, t: Date.now(), form: !!(S.task && S.task.awaiting) }); save(); renderLog(); record('user', text);
      if (!(await demoTurn(true))) { stage('route', { source: 'demo_limit' }); S.task = null; token = null; save(); say(DEMO_END); showTab('key'); return; }   // out of free turns
      if (!anyKey() && !demo.unlimited && demo.limit && demo.limit - demo.used === 2) setTimeout(() => say('Just so you know, 2 free turns are left. Add your API key in the Key tab to keep going.'), 0);
      const t = S.task;
      if (t && t.awaiting) { stage('route', { source: 'form', intent: t.awaiting.kind }); await handleAwaited(t, text); }
      else if (S.offer === 'apply' && (await offerReply(text))) { stage('route', { source: 'rules', intent: 'apply_offer_reply' }); }
      else {
        const rest = text.replace(GREET, '').trim();
        const g = await guardCheck(rest);
        if (g) { stage('route', { source: 'guard' }); declined(g.category, g.reply, 'page'); await advance(); return; }
        const chat = smallTalk(rest);
        if (chat) { stage('route', { source: 'small_talk' }); say(chat); }
        else await handleIntent(await understand(rest), rest);
      }
      await advance();
    } catch (e) { stage('error', { error: String(e.message || e).slice(0, 120) }, tr); say('Something went wrong on my side, so I stopped. Nothing was submitted.'); S.task = null; save(); console.error(e); }
    finally {
      S.metrics.push({ utt: text.slice(0, 40), ms: Math.round(now() - t0) }); busy = false; setMic();
      tr.done = true; stage('handled', { ms: Math.round(now() - t0) }, tr);
      if (S.navExpect) {   // a page change is under way: the next page records where it landed and closes the turn
        const exp = S.navExpect;
        setTimeout(() => { if (S.navExpect === exp && !tr.ended) { stage('page_loaded', { verified: false, why: 'no_navigation' }, tr); S.navExpect = null; save(); endTurn('navigation_failed', tr); } }, 4000);
      } else if (!speaking) { endTurn(undefined, tr); listenSoon(); }   // otherwise the turn ends when the reply has been spoken
      save();
    }
  }
  async function handleIntent(i, raw) {
    if (i.type === 'guard') return declined(i.category, i.reply, i.source);
    if (i.type === 'cancel') return say(S.task ? 'Okay, cancelled.' : 'Okay.'), S.task = null, save();
    if (i.type === 'navigate') { const g = await goDest(i.dest); if (!g) say("I couldn't find a page called " + i.dest + ' here.'); return; }
    if (i.type === 'filter') return filter(i.value);
    if (i.type === 'qa') return answer(i.q);
    if (i.type === 'form' || i.type === 'action') { startTask(i); say(i.goal === 'apply' ? 'Sure. I will find the application form and ask you for the details by voice. I will not submit anything until you confirm.' : 'Okay, let me get to the right place. I will check with you before doing anything final.'); }
  }
  const ASIDE = /^(what('s| is| are)\b|how (much|long|many|big)\b|where (is|are)\b|when (is|was|does|do)\b|who (is|are)\b|is there\b|do you (offer|have|provide|pay)\b|can you tell me\b)/i;
  async function handleAwaited(t, u) {
    const a = t.awaiting;
    if (isCancel(u)) { say(t.phase === 'confirm' || a.kind === 'confirm' ? "Okay, I won't go ahead. Anything I filled in stays on the page for you." : 'Okay, cancelled.'); S.task = null; token = null; save(); return; }
    if (a.kind !== 'choose' && ASIDE.test(u.trim())) {       // a question in the middle of a form: answer it, then carry on
      await answer(u);
      const { form } = currentForm(t); const f = a.kind === 'answer' && form && form.fields.find(x => x.key === a.key);
      say(f ? 'Back to your form. ' + question(f) : a.kind === 'confirm' ? 'Back to your form. Say yes to go ahead, tell me what to change, or cancel.' : 'Say done when you have finished that step.');
      return;
    }
    if (a.kind === 'choose') { t.roleQuery = u.replace(/^(the|a|an)\s+/i, ''); t.awaiting = null; t.phase = 'route'; save(); return; }
    if (a.kind === 'handoff') {
      if (isDone(u)) {
        if (a.why === 'file_upload') { const el = byId(a.id); if (!(el && el.files && el.files.length)) { say("I don't see a file attached yet. Please attach it, then say done."); return; } }
        t.handled[a.key] = true; t.awaiting = null; if (a.login) t.phase = 'route'; save(); return;
      }
      say('I am waiting for you to finish that step. Say done when it is complete, or cancel.'); return;
    }
    if (a.kind === 'answer') {
      const { form } = currentForm(t); const f = form && form.fields.find(x => x.key === a.key);
      if (!f) { t.awaiting = null; save(); return; }
      if (editMidForm(t, u, f)) return;
      if (isSkip(u) && !f.required) { t.answers[f.key] = ''; t.awaiting = null; t.reask = null; save(); return; }
      if (isSkip(u) && f.required) { say('That one is required, so I can\'t skip it. ' + question(f)); return; }
      const p = parseAnswer(f, u); if (!p.ok) { say(p.say); return; }
      if (f.kind === 'checkbox' && !p.value && f.required) { say("I can't continue without that agreement. Say yes to agree, or cancel."); return; }
      const r = applyAnswer(f, p.value); if (!r.ok) { say("I couldn't fill that field (" + r.why + ')'); return; }
      t.answers[f.key] = (f.kind === 'select' || f.kind === 'radio') ? p.value.label : p.value; t.lastKey = f.key; t.awaiting = null; t.reask = null; save(); return;
    }
    if (a.kind === 'confirm') {
      if (isAffirm(u)) {
        const el = byId(a.actionId);
        if (!el) { say('The page changed, so I need to read it back again.'); t.awaiting = null; t.phase = 'route'; save(); return; }
        const before = t.awaiting; t.awaiting = null; t.phase = 'submitted'; save();
        issueToken(a.actionId);        // the ONLY place a token is minted: a user utterance that passed isAffirm
        const r = callTool('click', { id: a.actionId });
        if (!r.ok) { say('I could not do that: ' + r.why + '.'); t.phase = 'confirm'; t.awaiting = before; save(); return; }
        for (let i = 0; i < 10; i++) {   // if the page navigates, this code is gone and resume() continues on the next page
          await settle(300);
          if ([...document.querySelectorAll('[role=alert],.error')].some(visible) || clean(document.querySelector('[role=status]')?.textContent)) break;
        }
        return;
      }
      if (/\b(change|edit|correct|update|fix|wrong|incorrect)\b/i.test(u)) { handleEdit(t, u); return; }
      if (/^(no|nope|nah|not now|not yet|don'?t|do not|wait|hold on|never ?mind)\b/i.test(u.trim()) || /\b(cancel|stop|abort)\b/i.test(u)) { say("Okay, I won't go ahead. Anything I filled in stays on the page for you."); S.task = null; token = null; save(); return; }
      say("I didn't hear a clear yes, so I haven't done anything. Say yes to go ahead, tell me what to change, or cancel."); return;
    }
  }

  /* ---------- boot / resume after navigation ---------- */
  async function resume() {
    busy = true;
    if (turn && !turn.ended && tnow() - turn.t0 > 60000) endTurn('abandoned');      // left open long ago (tab closed mid-turn)
    if (S.navExpect) {   // did the last navigation land where it meant to?
      stage('page_loaded', { verified: location.pathname === S.navExpect.path, ms: tnow() - S.navExpect.at });
      S.navExpect = null; save();
    }
    try { await settle(150); if (S.after === 'offer_apply' && !S.task) { S.after = null; offerApply(); } else if (S.after && S.task) { S.after = null; save(); } if (S.task && !S.task.awaiting) await advance(); else if (S.task && S.task.awaiting?.kind === 'confirm' && S.task.phase !== 'confirm') { /* state mismatch: re-read */ } }
    catch (e) { console.error(e); } finally { busy = false; if (turn && !turn.ended) { turn.done = true; if (!speaking) endTurn(); } }
  }
  function boot() {
    buildUI(); busy = !!(S.task && !S.task.awaiting); llmReady(); voiceStatus(); loadGuard(); loadRecordFlag();
    demoTurn(false).then(() => {   // first visit: open, and say how the demo works and how to unlock it
      if (!S.greeted) { S.greeted = true; save(); openPanel(true); say(greeting(), { onHeard: () => { S.greetSpoken = true; save(); } }); S.log[S.log.length - 1].form = true; save(); }   // the intro is not conversation memory
    });
    resume().then(listenSoon);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();

  /* Debugging surface. What any script on the page could do anyway (say something to Sifra, read its status, feed
     the mic) is always there. What could get round the confirmation gate (switching it off, minting a confirmation
     token, calling the tools directly) exists only on pages marked data-test-hooks, which the demo server adds
     locally and not on a public host. */
  window.__sifra = {
    hear, listen, llmReady, observe,
    traces: () => (S.traces || []).concat(turn && !turn.ended ? [turn] : []),
    useMicTrack: track => { micOverride = track ? new MediaStream([track]) : null; },
    speaking: () => speaking, bargeWatching: () => !!barge, stopSpeaking, describe,
    isApplyQuestion, wordsToInt, digitsFromSpeech, emailFromSpeech, dateFromSpeech, isAffirm, classify,
    status: () => ({ busy, awaiting: S.task?.awaiting?.kind || null, phase: S.task?.phase || null, task: !!S.task, seq: S.seq, last: [...S.log].reverse().find(m => m.who === 'agent')?.text || '' }),
    state: () => S,
  };
  if (script && script.hasAttribute('data-test-hooks')) {
    window.__sifraTest = { unspell, editWords: EDIT_WORDS };
    Object.assign(window.__sifra, { tools, callTool, issueToken, config: CFG,
      reset: () => { S = { task: null, log: [], actions: [], metrics: [], seq: 0, open: true }; token = null; save(); } });
  }
})();
