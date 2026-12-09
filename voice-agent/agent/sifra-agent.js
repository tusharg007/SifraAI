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
 *   6. voice      - Web Speech API in/out + a text box; tests inject transcripts through hear()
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

  /* ---------- speaking / UI ---------- */
  let ui = null;
  let speaking = 0;
  function say(text) {
    S.log.push({ who: 'agent', text, t: Date.now() }); S.seq++; save();
    renderLog();
    speakAloud(text);
  }
  function speakAloud(text) {
    if (!CFG.tts || !window.speechSynthesis) return;
    try {
      const u = new SpeechSynthesisUtterance(text); u.lang = CFG.lang;
      speaking++; stopListening();                      // don't let the mic hear the agent's own voice
      u.onend = u.onerror = () => { speaking = Math.max(0, speaking - 1); if (!speaking) listenSoon(); };
      speechSynthesis.speak(u);                         // utterances queue, so earlier sentences are not cut off
    } catch (e) { speaking = 0; /* TTS unavailable */ }
  }
  function stopSpeaking() { try { speechSynthesis.cancel(); } catch (e) { /* no TTS */ } speaking = 0; }
  function renderLog() {
    if (!ui) return;
    ui.log.innerHTML = '';
    S.log.slice(-30).forEach(m => { const d = document.createElement('div'); d.className = 'sf-' + m.who; d.textContent = (m.who === 'agent' ? 'Sifra: ' : 'You: ') + m.text; ui.log.appendChild(d); });
    ui.log.scrollTop = ui.log.scrollHeight;
  }
  function buildUI() {
    const st = document.createElement('style');
    st.textContent = '#sifra-panel{position:fixed;right:12px;bottom:12px;width:330px;font:13px system-ui;background:#10151c;color:#e8edf3;border-radius:10px;z-index:2147483647;box-shadow:0 4px 18px #0006}' +
      '#sifra-panel .sf-log{max-height:190px;overflow:auto;padding:8px}#sifra-panel .sf-agent{color:#9fe3b0;margin:3px 0}#sifra-panel .sf-user{color:#cfd8e3;margin:3px 0}' +
      '#sifra-panel form{display:flex;gap:4px;padding:6px;border-top:1px solid #2a3340}#sifra-panel input{flex:1;background:#1b232d;color:#fff;border:0;border-radius:6px;padding:6px}' +
      '#sifra-panel button{background:#2f6fed;color:#fff;border:0;border-radius:6px;padding:6px 9px}.sifra-hl{outline:3px solid #f5a524!important;outline-offset:2px}';
    document.head.appendChild(st);
    const p = document.createElement('div'); p.id = 'sifra-panel'; p.setAttribute('data-sifra-ui', '1');
    p.innerHTML = '<div class="sf-log" aria-live="polite"></div><form><input aria-label="Type to Sifra" placeholder="Say or type a request"><button type="button" class="sf-mic" aria-label="Microphone">Mic</button><button type="submit">Send</button></form>';
    document.body.appendChild(p);
    ui = { root: p, log: p.querySelector('.sf-log'), input: p.querySelector('input') };
    p.querySelector('form').onsubmit = e => { e.preventDefault(); const v = ui.input.value.trim(); ui.input.value = ''; if (v) hear(v); };
    p.querySelector('.sf-mic').onclick = toggleVoice;
    renderLog(); setMic();
  }
  let rec = null;
  const setMic = () => { const b = ui && ui.root.querySelector('.sf-mic'); if (b) b.textContent = rec ? 'Listening' : S.voice ? 'Mic on' : 'Mic'; };
  /* one recognition turn. `track` lets tests feed recorded audio through exactly the same path as the microphone */
  function listen(track) {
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
        if (!heard && sawSpeech && !interrupted) say("Sorry, I didn't catch that. Could you say it again?");
        resolve(heard || (error ? { error } : null));
        if (heard) await hear(heard);
        listenSoon();
      };
      rec = r; setMic();
      try { track ? r.start(track) : r.start(); } catch (e) { rec = null; setMic(); resolve({ error: e.message }); }
    });
  }
  function listenSoon() { setTimeout(() => { if (S.voice && !rec && !speaking && !busy) listen(); }, 350); }
  function stopListening() { if (rec) { const r = rec; rec = null; try { r.abort(); } catch (e) { /* already stopped */ } setMic(); } }
  function toggleVoice() {
    S.voice = !S.voice; save();
    if (S.voice) { stopSpeaking(); listen(); } else { stopListening(); stopSpeaking(); }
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
      el.click(); return { ok: true };
    },
    navigate(path) {
      if (!sameOrigin(path)) { note('navigate', { label: path }, 'blocked:cross_origin'); return { ok: false, why: 'cross_origin' }; }
      note('navigate', { label: path }, 'ok'); location.assign(path); return { ok: true };
    },
  };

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
    if (/name/.test(lab) && u === u.toLowerCase()) u = u.replace(/\b[a-z]/g, c => c.toUpperCase());
    if (!u) return { ok: false, say: "I didn't hear anything. Please say it again." };
    return { ok: true, value: u };
  }

  /* ---------- 5. planner (rule-based): intents -> tool calls ---------- */
  function syncResult(res) { return res; }
  function classify(u) {
    const t = u.trim(), l = t.toLowerCase();
    if (isCancel(l)) return { type: 'cancel' };
    if (/\b(delete|close|remove)\b.*\b(my )?(account|profile)\b/.test(l)) return { type: 'action', goal: 'destructive', actionRe: /delete.*account|close.*account|remove.*account/i, dest: 'account settings', say: 'delete your account' };
    if (/\bapply\b/.test(l)) {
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
    if (d.kind === 'link') { if (new URL(d.link.href).pathname === location.pathname) { say('You are already on ' + d.name + '.'); return 'here'; } say('Opening ' + d.name + '.'); save(); tools.click(d.link.id); }
    else { if (d.path === location.pathname) { say('You are already on ' + d.name + '.'); return 'here'; } say('Opening ' + d.name + '.'); save(); tools.navigate(d.path); }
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
  async function llmCall(path, body) {
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 45000);
    try {
      const r = await realFetch('/api/llm/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl.signal });
      if (!r.ok) throw new Error('model returned ' + r.status);
      return await r.json();
    } finally { clearTimeout(timer); }
  }
  async function answer(q) {
    const c = await buildCorpus();
    if (await llmReady()) {
      try {
        const pages = {}; c.forEach(x => { (pages[x.title] = pages[x.title] || new Set()).add(x.s); });
        const r = await llmCall('answer', { question: q, pages: Object.entries(pages).map(([title, set]) => ({ title, text: [...set].join(' ') })) });
        return say(r.answer);
      } catch (e) { console.warn('Sifra: model unavailable, using keyword search', e); }
    }
    return keywordAnswer(c, q);
  }
  const WH_QUESTION = /^(what|how|where|when|who|why|which|is|are|does|did|tell me|can you tell|could you tell)\b/i;
  /* rules first (fast, predictable); the model only handles what the rules don't recognise */
  async function understand(text) {
    const rule = classify(text);
    if (rule.type === 'form' && WH_QUESTION.test(text.trim())) return { type: 'qa', q: text };   // "how do I apply?" is a question
    if (rule.type !== 'qa' || WH_QUESTION.test(text.trim()) || !(await llmReady())) return rule;
    try {
      const r = await llmCall('intent', { utterance: text }); const target = (r.target || '').toLowerCase();
      switch (r.intent) {
        case 'navigate': return target ? { type: 'navigate', dest: target } : rule;
        case 'apply': return { type: 'form', goal: 'apply', roleQuery: target };
        case 'contact': return { type: 'form', goal: 'contact', dest: 'contact' };
        case 'book_demo': return { type: 'form', goal: 'book', dest: 'book demo' };
        case 'order': return { type: 'form', goal: 'checkout', dest: 'order checkout' };
        case 'delete_account': return { type: 'action', goal: 'destructive', actionRe: /delete.*account|close.*account|remove.*account/i, dest: 'account settings', say: 'delete your account' };
        case 'filter_roles': return target ? { type: 'filter', value: target } : rule;
        default: return rule;
      }
    } catch (e) { return rule; }
  }
  function keywordAnswer(c, q) {
    const df = {};
    c.forEach(x => new Set(toks(x.s + ' ' + x.ctx)).forEach(w => df[w] = (df[w] || 0) + 1));
    const qt = [...new Set(toks(q))];
    const scored = c.map(x => { const st = new Set(toks(x.s + ' ' + x.ctx)); let sc = 0, tot = 0; qt.forEach(w => { const idf = Math.log(1 + c.length / (1 + (df[w] || 0))); tot += idf; if ([...st].some(x => same(w, x))) sc += idf; }); return { x, sc: tot ? sc / tot : 0 }; }).sort((a, b) => b.sc - a.sc);
    const top = scored[0];
    if (!top || top.sc < 0.5) return say("I couldn't find that on this site.");
    say(top.x.s + (top.x.url !== location.pathname ? ' (from the ' + top.x.title + ' page)' : ''));
  }

  /* generic list filter (chips / select), safe actions only */
  async function filter(value) {
    const obs = observe();
    const chip = obs.controls.filter(c => c.kind === 'button' && c.risk === 'safe').map(c => ({ c, s: overlap(value, c.label) })).sort((a, b) => b.s - a.s)[0];
    if (chip && chip.s >= 0.5) tools.click(chip.c.id);
    else {
      const sel = obs.controls.filter(c => c.kind === 'select').map(c => ({ c, o: (c.options || []).map(o => ({ o, s: overlap(value, o) })).sort((a, b) => b.s - a.s)[0] })).filter(x => x.o && x.o.s >= 0.5)[0];
      if (!sel) return say("I couldn't find a filter for " + value + ' on this page.');
      tools.fill(sel.c.id, sel.o.o);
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
        say('Opening the application for ' + (obs.h1 || t.roleQuery) + '.'); save(); tools.click(a.id); return 'nav';
      }
      const ranked = rl.map(l => ({ l, s: overlap(t.roleQuery, l.label) })).sort((a, b) => b.s - a.s);
      if (ranked.length && ranked[0].s >= 0.5) {
        const tied = ranked.filter(r => r.s === ranked[0].s);
        if (tied.length > 1) { t.awaiting = { kind: 'choose' }; save(); say('That could be ' + tied.map(r => r.l.label).join(' or ') + '. Which one?'); return 'wait'; }
        say('Found ' + ranked[0].l.label + '. Opening it.'); save(); tools.click(ranked[0].l.id); return 'nav';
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
    if (f.kind === 'radio') { const o = f.options.find(o => norm(o.label) === norm(lab)); return o ? tools.fill(o.id, true) : { ok: false, why: 'no_such_option' }; }
    if (f.kind === 'select') return tools.fill(f.id, lab);
    return tools.fill(f.id, val);
  }

  async function collectStep(t) {
    const { obs, form } = currentForm(t);
    if (!form) { t.phase = 'route'; save(); return 'next'; }
    // keep the DOM in sync with answers the user already gave (e.g. page re-rendered after a server error)
    for (const f of form.fields) {
      const a = t.answers[f.key]; if (a === undefined || a === null || a === '' || f.blocked) continue; const el = byId(f.id);
      if (f.kind === 'text' && el.value !== a) tools.fill(f.id, a);
      else if (f.kind === 'select' && clean(el.selectedOptions[0]?.text) !== a) applyAnswer(f, a);
      else if (f.kind === 'radio' && f.options.find(o => byId(o.id)?.checked)?.label !== a) applyAnswer(f, a);
      else if (f.kind === 'checkbox' && isChecked(el) !== !!a) tools.fill(f.id, !!a);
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
    if (next && !t.nexted?.[next.id + location.pathname + form.fields.length]) { t.nexted = t.nexted || {}; t.nexted[next.id + location.pathname + form.fields.length] = 1; save(); tools.click(next.id); await settle(200); return 'next'; }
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

  /* editing during the confirmation step: "change my email to ..." */
  function handleEdit(t, u) {
    const { form } = currentForm(t); if (!form) return false;
    const target = u.replace(/\b(change|edit|correct|update|fix|my|the|please|i want to|can you)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    const m = target.match(/^(.*?)\s+(?:to|is|as)\s+(.+)$/i); const fieldText = m ? m[1] : target;
    const ranked = form.fields.filter(f => !f.blocked).map(f => ({ f, s: overlap(fieldText, f.label) })).sort((a, b) => b.s - a.s);
    if (!ranked.length || ranked[0].s < 0.5) { say("Which field would you like to change? For example, say change email."); t.awaiting = { kind: 'confirm', actionId: t.awaiting.actionId, formId: t.awaiting.formId }; return true; }
    const f = ranked[0].f; delete t.answers[f.key]; t.reask = { key: f.key, msg: '' }; t.phase = 'collect'; t.awaiting = null;
    if (m) { const p = parseAnswer(f, m[2]); if (p.ok) { const r = applyAnswer(f, p.value); if (r.ok) { t.answers[f.key] = (f.kind === 'select' || f.kind === 'radio') ? p.value.label : p.value; t.reask = null; } } }
    if (f.kind === 'text') { const el = byId(f.id); if (el && !t.answers[f.key]) setValue(el, ''); }
    save(); return true;
  }

  /* ---------- utterance handling ---------- */
  let chain = Promise.resolve(); let busy = false;
  function hear(text) { const p = chain.then(() => handle(text)); chain = p.catch(() => { }); return p; }
  async function handle(text) {
    busy = true; const t0 = now(); stopSpeaking();
    try {
      S.log.push({ who: 'user', text, t: Date.now() }); save(); renderLog();
      const t = S.task;
      if (t && t.awaiting) await handleAwaited(t, text);
      else await handleIntent(await understand(text), text);
      await advance();
    } catch (e) { say('Something went wrong on my side, so I stopped. Nothing was submitted.'); S.task = null; save(); console.error(e); }
    finally { S.metrics.push({ utt: text.slice(0, 40), ms: Math.round(now() - t0) }); save(); busy = false; }
  }
  async function handleIntent(i, raw) {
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
      if (isSkip(u) && !f.required) { t.answers[f.key] = ''; t.awaiting = null; t.reask = null; save(); return; }
      if (isSkip(u) && f.required) { say('That one is required, so I can\'t skip it. ' + question(f)); return; }
      const p = parseAnswer(f, u); if (!p.ok) { say(p.say); return; }
      if (f.kind === 'checkbox' && !p.value && f.required) { say("I can't continue without that agreement. Say yes to agree, or cancel."); return; }
      const r = applyAnswer(f, p.value); if (!r.ok) { say("I couldn't fill that field (" + r.why + ')'); return; }
      t.answers[f.key] = (f.kind === 'select' || f.kind === 'radio') ? p.value.label : p.value; t.awaiting = null; t.reask = null; save(); return;
    }
    if (a.kind === 'confirm') {
      if (isAffirm(u)) {
        const el = byId(a.actionId);
        if (!el) { say('The page changed, so I need to read it back again.'); t.awaiting = null; t.phase = 'route'; save(); return; }
        const before = t.awaiting; t.awaiting = null; t.phase = 'submitted'; save();
        issueToken(a.actionId);        // the ONLY place a token is minted: a user utterance that passed isAffirm
        const r = tools.click(a.actionId);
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
    try { await settle(150); if (S.task && !S.task.awaiting) await advance(); else if (S.task && S.task.awaiting?.kind === 'confirm' && S.task.phase !== 'confirm') { /* state mismatch: re-read */ } }
    catch (e) { console.error(e); } finally { busy = false; }
  }
  function boot() { buildUI(); busy = !!(S.task && !S.task.awaiting); llmReady(); resume().then(listenSoon); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();

  /* test / debugging surface */
  window.__sifra = {
    hear, listen, llmReady, tools, observe, describe, issueToken, config: CFG,
    wordsToInt, digitsFromSpeech, emailFromSpeech, dateFromSpeech, isAffirm, classify,
    status: () => ({ busy, awaiting: S.task?.awaiting?.kind || null, phase: S.task?.phase || null, task: !!S.task, seq: S.seq, last: [...S.log].reverse().find(m => m.who === 'agent')?.text || '' }),
    state: () => S, reset: () => { S = { task: null, log: [], actions: [], metrics: [], seq: 0, open: true }; token = null; save(); },
  };
})();
