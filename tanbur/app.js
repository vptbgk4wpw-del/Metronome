/* Tanbur — nauka z wideo. Bez zależności.
   Dźwięk gra AudioWorklet (tempo, tonika, pętla), wideo jest wyciszone i podąża za dźwiękiem. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const app = $('app'), video = $('video'), tab = $('tab'), over = $('over'), neck = $('neck');
  const FRETS = 14, NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
  const PRE = 0.02; // pętla zaczyna się tuż przed uderzeniem
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const noteName = (m) => NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
  const cents = (c) => (c > 0 ? '+' : c < 0 ? '−' : '±') + Math.abs(c) + ' c';
  const clock = (t) => `${Math.floor(t / 60)}:${(t % 60 < 10 ? '0' : '') + (Math.floor(t * 10) / 10 % 60).toFixed(1)}`;

  /* ---------- stan ---------- */
  let S = null;            // zapisywany stan nagrania
  let buf = null, peaks = null, url = null, dur = 0;
  let playing = false, pos = 0, sel = -1, pps = 120, dirty = true, loadId = 0;
  const fresh = (id, name) => ({ id, name, added: Date.now(), open: null, lower: 7, notes: null, onsets: [], loops: [], A: null, B: null, loop: false, tempo: 100, shift: 0, mirror: false });

  /* ---------- pamięć (IndexedDB): wideo i ustawienia zostają na urządzeniu ---------- */
  const db = new Promise((ok) => {
    try {
      const r = indexedDB.open('tanbur', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('blobs'); r.result.createObjectStore('meta', { keyPath: 'id' }); };
      r.onsuccess = () => ok(r.result); r.onerror = r.onblocked = () => ok(null);
    } catch (e) { ok(null); }
  });
  const idb = async (store, mode, fn) => {
    const d = await db; if (!d) return undefined;
    return new Promise((ok) => {
      try {
        const tx = d.transaction(store, mode), r = fn(tx.objectStore(store));
        tx.oncomplete = () => ok(r.result === undefined && mode === 'readwrite' ? true : r.result);
        tx.onerror = tx.onabort = () => ok(undefined);
      } catch (e) { ok(undefined); }
    });
  };
  let saveT = 0, stored = false;
  const saveNow = () => { clearTimeout(saveT); saveT = 0; if (S && stored) idb('meta', 'readwrite', (s) => s.put(S)); };
  const save = () => { if (!saveT) saveT = setTimeout(saveNow, 400); };
  addEventListener('pagehide', () => { if (saveT) saveNow(); });

  /* ---------- dźwięk ---------- */
  let ctx = null, node = null, ready = null, gen = 0, mark = null;
  function audio() {
    if (!ready) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      ready = (async () => {
        if (!ctx.audioWorklet) throw new Error('Otwórz stronę przez https lub localhost.');
        await ctx.audioWorklet.addModule('player-worklet.js');
        node = new AudioWorkletNode(ctx, 'tanbur-player', { numberOfInputs: 0, outputChannelCount: [2] });
        node.connect(ctx.destination);
        node.port.onmessage = ({ data: m }) => { if (m.gen !== gen) return; mark = m; if (m.ended) { stop(); seek(S.A || 0); } };
      })();
    }
    return ready;
  }
  const send = (m) => node && node.port.postMessage(m);
  const range = () => (S.A != null ? [S.A, S.B] : [0, dur]);
  function sendLoop() { const [a, b] = range(); send(S.loop ? { loop: true, a: Math.round(a * ctx.sampleRate), b: Math.round(b * ctx.sampleRate) } : { loop: false }); }
  function sendSound() { send({ rate: S.tempo / 100, pitch: Math.pow(2, S.shift / 12) }); }
  function seek(t) {
    pos = clamp(t, 0, Math.max(0, dur - 0.01)); mark = null; gen++;
    send({ seek: Math.round(pos * ctx.sampleRate), gen }); dirty = true;
  }
  let wake = null;
  async function play() {
    if (!S || !buf || playing) return;
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* noop */ }
    playing = true; paintPlay();
    if (ctx.state !== 'running') await ctx.resume();
    if (!playing) return;
    const [a, b] = range();
    seek(S.loop && (pos < a - 0.05 || pos >= b) ? a : pos >= dur - 0.05 ? a : pos);
    send({ play: true });
    video.play().catch(() => {});
    try { if (navigator.wakeLock) wake = await navigator.wakeLock.request('screen'); } catch (e) { /* noop */ }
    if (!playing) release();
  }
  const release = () => { if (wake) wake.release().catch(() => {}); wake = null; };
  function stop() { if (!playing) return; pos = here(); playing = false; send({ play: false }); video.pause(); release(); paintPlay(); dirty = true; }
  const toggle = () => (playing ? stop() : play());
  function paintPlay() { $('play').textContent = playing ? 'Stop' : 'Start'; $('play').setAttribute('aria-pressed', playing); }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && playing && navigator.wakeLock) navigator.wakeLock.request('screen').then((w) => { wake = w; }).catch(() => {}); });

  /* położenie w nagraniu słyszane w tej chwili */
  function here() {
    if (!playing || !mark) return pos;
    const lat = ctx.outputLatency || ctx.baseLatency || 0;
    let p = mark.pos / ctx.sampleRate + (ctx.currentTime - mark.time - lat) * S.tempo / 100;
    if (S.loop) { const [a, b] = range(), pre = mark.pos / ctx.sampleRate >= a; if (p >= b) p = a + (p - b) % (b - a); else if (pre && p < a) p = Math.max(a, b - (a - p)); }
    return clamp(p, 0, dur);
  }

  /* ---------- wideo podąża za dźwiękiem ---------- */
  function syncVideo(p) {
    if (app.dataset.kind !== 'video' || video.readyState < 1 || video.seeking) return;
    const err = p - video.currentTime, rate = S.tempo / 100;
    if (!playing) { if (Math.abs(err) > 0.015) video.currentTime = p; return; }
    if (video.paused) video.play().catch(() => {});
    if (Math.abs(err) > 0.2) { video.currentTime = clamp(p + 0.04 * rate, 0, dur); video.playbackRate = rate; } else {
      const want = clamp(rate * (1 + (Math.abs(err) > 0.025 ? err * 1.5 : 0)), 0.1, 4);
      if (Math.abs(video.playbackRate - want) > 0.01) video.playbackRate = want;
    }
  }

  /* ---------- otwieranie pliku ---------- */
  const status = (t, err) => { $('status').textContent = t || ''; $('status').classList.toggle('err', !!err); };
  async function openFile(file) {
    if (!file) return;
    const id = file.name + '|' + file.size;
    const old = await idb('meta', 'readonly', (s) => s.get(id));
    await load(file, old || fresh(id, file.name.replace(/\.[^.]+$/, '')));
  }
  async function load(blob, meta) {
    const my = ++loadId;
    if (saveT) saveNow();
    if (S) stop();
    S = meta; buf = null; peaks = null; sel = -1; pos = 0; dur = 0; view.s = 1; view.x = view.y = 0; stored = false;
    app.dataset.state = 'open'; app.dataset.kind = 'video'; $('openNew').textContent = 'Otwórz';
    if (url) URL.revokeObjectURL(url);
    video.src = url = URL.createObjectURL(blob);
    renderAll(); status('Wczytuję…');
    idb('blobs', 'readwrite', (s) => s.put(blob, meta.id)).then((ok) => {
      if (my === loadId && ok) { stored = true; save(); localStorage.setItem('tanbur-last', meta.id); if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); }
    });
    try {
      await audio();
      let x;
      try { x = mono(await ctx.decodeAudioData(await blob.arrayBuffer())); } catch (e) { x = await capture(url, my); }
      if (my !== loadId) return;
      buf = x; dur = x.length / ctx.sampleRate; makePeaks();
      send({ load: x.slice(), onsets: S.onsets.map((t) => t * ctx.sampleRate) });
      if (S.B > dur) S.A = S.B = null;
      sendSound(); sendLoop(); seek(S.A || 0);
      renderAll();
      if (S.notes) status(''); else await analyse({}, true);
    } catch (e) {
      if (my === loadId) status(/https/.test(e.message) ? e.message : 'Nie da się odczytać dźwięku z tego pliku.', true);
    }
  }
  video.addEventListener('loadedmetadata', () => { app.dataset.kind = video.videoWidth ? 'video' : 'audio'; dirty = true; });
  video.addEventListener('error', () => { if (video.src) { app.dataset.kind = 'audio'; dirty = true; } });
  function mono(b) {
    const n = b.numberOfChannels, x = new Float32Array(b.length);
    for (let c = 0; c < n; c++) { const d = b.getChannelData(c); for (let i = 0; i < x.length; i++) x[i] += d[i] / n; }
    return x;
  }
  /* gdy przeglądarka nie dekoduje dźwięku wprost z pliku wideo: nagraj go raz w czasie rzeczywistym */
  async function capture(src, my) {
    const v = document.createElement('video'); v.src = src; v.playsInline = true;
    await new Promise((ok, no) => { v.onloadedmetadata = ok; v.onerror = () => no(new Error('plik')); });
    const sr = ctx.sampleRate, x = new Float32Array(Math.ceil(v.duration * sr)), s = ctx.createMediaElementSource(v), p = ctx.createScriptProcessor(4096, 2, 1);
    let at = -1;
    p.onaudioprocess = (e) => {
      if (v.paused || !v.currentTime) return;
      const m = mono(e.inputBuffer);
      if (at < 0) at = Math.max(0, Math.round(v.currentTime * sr) - m.length);
      for (let i = 0; i < m.length && at < x.length; i++) x[at++] = m[i];
      if (my === loadId) status(`Odczyt dźwięku ${Math.round(100 * at / x.length)} %`);
    };
    s.connect(p); p.connect(ctx.destination);
    try {
      if (ctx.state !== 'running') await ctx.resume();
      await v.play();
      await new Promise((ok, no) => { v.onended = ok; v.onerror = no; const t = setInterval(() => { if (my !== loadId || v.ended) { clearInterval(t); v.pause(); ok(); } }, 300); });
    } finally { s.disconnect(); p.disconnect(); }
    if (at <= 0) throw new Error('cisza');
    return x;
  }

  /* ---------- wideo z linku: pobiera pomocnik.py na tym samym komputerze ---------- */
  function tidy(text) {
    let t = (text || '').trim(); if (!/^https?:\/\//i.test(t)) t = 'https://' + t;
    try {
      const u = new URL(t); if (!/\./.test(u.hostname) || /\s/.test(t)) return null;
      if (/(^|\.)(instagram|tiktok)\.com$/.test(u.hostname)) u.search = ''; // śledzące dodatki; ten sam film = ten sam adres
      u.hash = ''; return u.href;
    } catch (e) { return null; }
  }
  const linkMsg = (t, err) => { $('linkMsg').textContent = t; $('linkMsg').classList.toggle('err', !!err); };
  let fetching = false;
  async function openLink(text, cookies) {
    const url = tidy(text); $('help').hidden = $('useCookies').hidden = true;
    if (!url) return linkMsg('To nie wygląda na link.', true);
    if (fetching) return;
    fetching = true; $('linkGo').disabled = true;
    try {
      const id = 'link|' + url, meta = await idb('meta', 'readonly', (s) => s.get(id)), old = meta && await idb('blobs', 'readonly', (s) => s.get(id));
      if (old) { linkMsg(''); return void load(old, meta); } // już pobrane: poprawki i pętle zostają
      linkMsg('Pobieram…');
      const head = { headers: { 'X-Tanbur': '1' } };
      const helper = await fetch('../api/ping', head).then((r) => (r.ok ? r.json() : {})).then((j) => j.tanbur === true).catch(() => false);
      let blob = null, name = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || 'wideo').replace(/\.[^.]+$/, '');
      if (helper) {
        const r = await fetch(`../api/fetch?url=${encodeURIComponent(url)}${cookies ? '&cookies=1' : ''}`, head);
        if (!r.ok) {
          const e = await r.json().catch(() => ({}));
          $('useCookies').hidden = e.error !== 'login' || !!cookies;
          return linkMsg((e.text || 'Nie udało się pobrać.') + (e.error === 'login' && cookies ? ' Zaloguj się w Chrome i spróbuj ponownie.' : ''), true);
        }
        name = decodeURIComponent(r.headers.get('X-Title') || '') || name; blob = await r.blob();
      } else { // bez pomocnika działa tylko bezpośredni adres pliku, jeśli serwer na to pozwala
        const r = await fetch(url).catch(() => null), type = r && r.ok ? r.headers.get('Content-Type') || '' : '';
        if (/^(video|audio)\//.test(type)) blob = await r.blob();
      }
      if (!blob) { $('localLink').href = 'http://localhost:8765/tanbur/?url=' + encodeURIComponent(url); $('help').hidden = false; return linkMsg('Ten link trzeba otworzyć na komputerze.', true); }
      linkMsg(''); load(blob, fresh(id, name));
    } catch (e) { linkMsg('Połączenie przerwane. Sprawdź, czy okno programu Tanbur jest otwarte.', true); } finally { fetching = false; $('linkGo').disabled = false; }
  }

  /* ---------- transkrypcja ---------- */
  let worker = null, jobs = 0, workerHas = null;
  function analyse(tuning) {
    const job = ++jobs, own = S, my = loadId;
    if (!worker) worker = new Worker('worker.js');
    status('Analiza…');
    return new Promise((ok) => {
      worker.onerror = () => { status('Analiza się nie udała.', true); ok(); };
      worker.onmessage = ({ data: m }) => {
        if (m.id !== jobs || my !== loadId) return;
        if (m.error) { status('Analiza się nie udała: ' + m.error, true); return ok(); }
        if (m.progress != null) return status(`${m.label} ${Math.round(100 * m.progress)} %`);
        own.open = m.open; own.lower = m.lower; own.notes = m.notes; own.onsets = m.onsets;
        send({ onsets: m.onsets.map((t) => t * ctx.sampleRate) });
        sel = -1; status(m.notes.length ? '' : 'Nie znalazłem nut.'); save(); renderAll(); ok();
      };
      const msg = { id: job, open: tuning.open, lower: tuning.lower };
      if (workerHas !== my) { msg.samples = buf; msg.sampleRate = ctx.sampleRate; workerHas = my; }
      worker.postMessage(msg);
    });
  }

  /* ---------- nuty i gryf ---------- */
  const place = (p) => (p >= 0 ? { low: false, f: p } : { low: true, f: p + S.lower });
  function noteAt(t) {
    const n = S.notes || []; let lo = 0, hi = n.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (n[m].t <= t) lo = m + 1; else hi = m; }
    return lo - 1;
  }
  const NX = 36, SCALE = 664 / (1 - Math.pow(2, -FRETS / 12)), fx = (n) => NX + SCALE * (1 - Math.pow(2, -n / 12));
  const dotX = (n) => (n === 0 ? 14 : fx(n) - 0.38 * (fx(n) - fx(n - 1))), dotY = (low) => (low ? 62 : 32.5);
  let nowDot, nextDot, usedG;
  function buildNeck() {
    let h = `<rect class="wood" x="${NX}" y="14" width="${720 - NX}" height="64"/>`;
    for (let n = 1; n <= FRETS; n++) h += `<line class="fret" x1="${fx(n)}" x2="${fx(n)}" y1="14" y2="78"/><text data-f="${n}" x="${dotX(n)}" y="102">${n}</text>`;
    h += `<text data-f="0" x="14" y="102">0</text><line class="nut" x1="${NX}" x2="${NX}" y1="12" y2="80"/>`;
    h += [30, 35].map((y) => `<line class="str" x1="${NX}" x2="720" y1="${y}" y2="${y}"/>`).join('') + `<line class="str low" x1="${NX}" x2="720" y1="62" y2="62"/>`;
    neck.innerHTML = h + '<g id="used"></g><circle class="next-dot" r="10" visibility="hidden"/><circle class="now-dot" r="13" visibility="hidden"/>';
    usedG = $('used'); nextDot = neck.querySelector('.next-dot'); nowDot = neck.querySelector('.now-dot');
  }
  function drawUsed() {
    const sum = {}, [a, b] = range(); let max = 0; lo = 0; hi = 7;
    for (const n of S.notes || []) { lo = Math.min(lo, n.p); hi = Math.max(hi, n.p); }
    for (const n of S.notes || []) if (n.t + n.d > a + 0.05 && n.t < b - 0.03) max = Math.max(max, sum[n.p] = (sum[n.p] || 0) + n.d);
    usedG.innerHTML = Object.keys(sum).map((p) => { const q = place(+p); return `<circle class="used-dot" cx="${dotX(q.f)}" cy="${dotY(q.low)}" r="${(3.5 + 4 * Math.sqrt(sum[p] / max)).toFixed(1)}"/>`; }).join('');
    const on = new Set(Object.keys(sum).map((p) => place(+p).f));
    neck.querySelectorAll('text').forEach((t) => t.classList.toggle('used', on.has(+t.dataset.f)));
  }
  let shown = '';
  function drawNow(p) {
    const N = S.notes || [], i = noteAt(p + 0.005), n = N[i] && p < N[i].t + N[i].d ? N[i] : null;
    let j = i + 1; const [a, b] = range();
    if (S.loop && playing && (!N[j] || N[j].t >= b - 0.03)) j = N.findIndex((q) => q.t >= a - 0.03);
    const nx = N[j] && (!n || N[j].p !== n.p) ? N[j] : null;
    const key = [n && n.p, n && n.c, nx && nx.p, S.shift, S.open, S.lower].join();
    if (key === shown) return; shown = key;
    const put = (el, q) => { el.setAttribute('visibility', q ? 'visible' : 'hidden'); if (q) { const w = place(q.p); el.setAttribute('cx', dotX(w.f)); el.setAttribute('cy', dotY(w.low)); } };
    put(nowDot, n); put(nextDot, nx);
    $('nowFret').textContent = n ? place(n.p).f : '–';
    $('nowNote').textContent = n ? noteName(Math.round(S.open + S.shift) + n.p) : '';
    $('nowCents').textContent = n && n.c != null ? cents(n.c) : '';
  }

  /* ---------- rysowanie: nuty i całe nagranie ---------- */
  let col = {};
  function colors() { const c = getComputedStyle(document.documentElement); for (const k of ['ink', 'mute', 'hair', 'red', 'bg', 'cell']) col[k] = c.getPropertyValue('--' + k).trim(); dirty = true; }
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', colors);
  function surface(c) {
    const r = Math.min(3, devicePixelRatio || 1), w = c.clientWidth, h = c.clientHeight;
    if (c.width !== Math.round(w * r) || c.height !== Math.round(h * r)) { c.width = Math.round(w * r); c.height = Math.round(h * r); }
    const g = c.getContext('2d'); g.setTransform(r, 0, 0, r, 0, 0); g.clearRect(0, 0, w, h); return { g, w, h };
  }
  const headX = (w) => Math.round(w * 0.36);
  let lo = 0, hi = FRETS; // zakres progów w nagraniu
  const yOf = (p, h) => h - 14 - (p - lo) / (hi - lo) * (h - 38);
  function drawTab(p) {
    const { g, w, h } = surface(tab), x0 = headX(w), X = (t) => x0 + (t - p) * pps, N = S.notes || [];
    if (S.A != null) { g.fillStyle = col.cell; g.fillRect(X(S.A), 0, (S.B - S.A) * pps, h); }
    g.fillStyle = col.hair; for (let s = Math.ceil(p - x0 / pps); X(s) < w; s++) if (s >= 0 && s <= dur) g.fillRect(X(s), h - 5, 1, 5);
    g.textBaseline = 'alphabetic'; let lastX = -99; const cur = noteAt(p + 0.005);
    for (let i = Math.max(0, noteAt(p - x0 / pps) - 1); i < N.length; i++) {
      const n = N[i], x = X(n.t), len = Math.max(3, n.d * pps - 2), y = yOf(n.p, h); if (x > w) break;
      const on = i === cur && p < n.t + n.d, q = place(n.p);
      g.fillStyle = on || i === sel ? col.red : col.ink;
      g.fillRect(x, y, len, 3);
      if (n.hits && n.hits.length > 2) for (const t of n.hits) g.fillRect(X(t), y - 2, 1.5, 7);
      if (q.low) g.fillRect(x, y + 5, len, 1);
      const same = i && N[i - 1].p === n.p && x - lastX < 13;
      if (!same) { g.font = `${on || i === sel ? 700 : 500} 14px ${getComputedStyle(document.body).fontFamily}`; g.fillText(q.f, x, y - 4); lastX = x; }
      if (i === sel) { g.strokeStyle = col.red; g.lineWidth = 1; g.strokeRect(x - 3.5, y - 18.5, Math.max(20, len + 6), 26); }
    }
    if (S.A != null) for (const [t, d] of [[S.A, 1], [S.B, -1]]) { g.fillStyle = col.ink; g.fillRect(X(t) - 1, 0, 2, h); g.fillRect(X(t) - (d > 0 ? 1 : 9), 0, 10, 8); }
    g.fillStyle = col.red; g.fillRect(x0, 0, 1.5, h);
  }
  function makePeaks() { const n = 1000; peaks = new Float32Array(n); let mx = 1e-6; for (let i = 0; i < n; i++) { let m = 0; for (let k = Math.floor(i * buf.length / n), e = Math.floor((i + 1) * buf.length / n); k < e; k += 3) m = Math.max(m, Math.abs(buf[k])); peaks[i] = m; mx = Math.max(mx, m); } for (let i = 0; i < n; i++) peaks[i] /= mx; }
  function drawOver(p) {
    const { g, w, h } = surface(over); if (!peaks) return;
    const X = (t) => t / dur * w;
    if (S.A != null) { g.fillStyle = col.cell; g.fillRect(X(S.A), 0, X(S.B - S.A), h); }
    for (let x = 0; x < w; x += 2) { const t = x / w * dur, a = peaks[Math.floor(x / w * peaks.length)] * (h - 10); g.fillStyle = S.A != null && t >= S.A && t < S.B ? col.ink : col.mute; g.fillRect(x, (h - a) / 2, 1, Math.max(1, a)); }
    if (S.A != null) { g.fillStyle = col.ink; g.fillRect(X(S.A) - 1, 0, 2, h); g.fillRect(X(S.B) - 1, 0, 2, h); }
    g.fillStyle = col.red; g.fillRect(X(p) - 0.75, 0, 1.5, h);
  }
  function frame() {
    requestAnimationFrame(frame);
    if (!S || app.dataset.state === 'empty') return;
    if (buf) syncVideo(here());
    if (!playing && !dirty) return;
    dirty = false; const p = here();
    drawTab(p); drawOver(p); drawNow(p);
  }

  /* ---------- pętla ---------- */
  function snap(t) {
    for (const list of [(S.notes || []).map((n) => n.t), S.onsets]) { // najpierw początki nut, potem pojedyncze uderzenia
      let b = null; for (const o of list) if (Math.abs(o - PRE - t) < 0.15 && (b === null || Math.abs(o - PRE - t) < Math.abs(b - t))) b = o - PRE;
      if (b !== null) return clamp(b, 0, dur);
    }
    return t;
  }
  function setLoop(a, b, opt = {}) {
    if (a == null) { S.A = S.B = null; } else {
      if (a > b) [a, b] = [b, a];
      if (opt.snap) { const a2 = snap(a), b2 = snap(b); if (b2 - a2 >= 0.15) { a = a2; b = b2; } }
      S.A = clamp(a, 0, dur - 0.15); S.B = clamp(Math.max(b, S.A + 0.15), 0, dur);
    }
    if (opt.on != null) S.loop = opt.on;
    sendLoop(); renderLoop(); drawUsed(); shown = ''; dirty = true; save();
  }
  const same = (l) => S.A != null && Math.abs(l[0] - S.A) < 0.01 && Math.abs(l[1] - S.B) < 0.01;
  function renderLoop() {
    $('tA').textContent = S.A != null ? clock(S.A) : '–'; $('tB').textContent = S.A != null ? clock(S.B) : '–';
    $('loop').setAttribute('aria-pressed', !!S.loop);
    $('back').textContent = S.A != null ? 'Od A' : 'Od 0';
    const k = S.loops.findIndex(same), box = $('chips'); box.textContent = '';
    S.loops.forEach((l, i) => {
      const b = document.createElement('button'); b.textContent = i + 1; b.setAttribute('aria-pressed', i === k); b.setAttribute('aria-label', `Fragment ${i + 1}: ${clock(l[0])}–${clock(l[1])}`);
      b.onclick = () => { setLoop(l[0], l[1], { on: true }); seek(l[0]); }; box.append(b);
    });
    $('saveLoop').hidden = S.A == null || k >= 0; $('dropLoop').hidden = S.A == null;
    $('dropLoop').textContent = k >= 0 ? 'Usuń' : 'Wyczyść';
  }
  $('setA').onclick = () => { if (!buf) return; const p = here(); setLoop(p, S.B != null && S.B > p + 0.15 ? S.B : dur, { snap: true, on: true }); };
  $('setB').onclick = () => { if (!buf) return; const p = here(); setLoop(S.A != null && S.A < p - 0.15 ? S.A : 0, p, { snap: true, on: true }); if (playing) seek(S.A); };
  $('saveLoop').onclick = () => { S.loops.push([S.A, S.B]); S.loops.sort((a, b) => a[0] - b[0] || a[1] - b[1]); renderLoop(); save(); };
  $('dropLoop').onclick = () => { const k = S.loops.findIndex(same); if (k >= 0) S.loops.splice(k, 1); setLoop(null, null, { on: false }); };
  $('loop').onclick = () => { if (!S || !buf) return; S.loop = !S.loop; sendLoop(); renderLoop(); save(); if (S.loop && playing) { const [a, b] = range(), p = here(); if (p < a || p >= b) seek(a); } };
  $('back').onclick = () => { if (S && buf) seek(S.A || 0); };
  $('play').onclick = toggle;

  /* przeciąganie po całym nagraniu: zaznacz fragment; dotknięcie: przejdź tam */
  function drag(el, start) {
    el.addEventListener('pointerdown', (e) => {
      if (!S || !buf || (e.pointerType === 'mouse' && e.button)) return;
      const r = el.getBoundingClientRect(), h = start(e.clientX - r.left, e.clientY - r.top, r.width, r.height); if (!h) return;
      el.setPointerCapture(e.pointerId); const x0 = e.clientX; let moved = false;
      const mv = (q) => { if (q.pointerId !== e.pointerId) return; if (!moved && Math.abs(q.clientX - x0) < 6) return; moved = true; h.move(q.clientX - r.left, q.clientX - x0); };
      const up = (q) => { if (q.pointerId !== e.pointerId) return; el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); if (pinch) return; if (moved) h.end && h.end(); else if (q.type === 'pointerup') h.tap && h.tap(); };
      el.addEventListener('pointermove', mv); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
    });
  }
  let pinch = null;
  drag(over, (x, _, w) => {
    const T = (v) => clamp(v / w * dur, 0, dur), near = (t) => S.A != null && Math.abs(x - t / dur * w) < 14;
    const tap = () => { sel = -1; renderNote(); seek(T(x)); };
    const fixed = near(S.B) ? S.A : near(S.A) ? S.B : T(x);
    return { tap, move: (v) => setLoop(fixed, T(v), { on: true }), end: () => { setLoop(S.A, S.B, { snap: true, on: true }); seek(S.A); } };
  });
  drag(tab, (x, y, w, h) => {
    const p0 = here(), T = (v) => p0 + (v - headX(w)) / pps;
    const edge = S.A == null ? null : Math.abs(T(x) - S.B) * pps < 12 ? 'B' : Math.abs(T(x) - S.A) * pps < 12 ? 'A' : null;
    const tap = () => {
      const t = T(x), i = (S.notes || []).findIndex((n) => t >= n.t - 5 / pps && t < n.t + Math.max(n.d, 14 / pps));
      sel = i >= 0 && Math.abs(yOf(S.notes[i].p, h) - 6 - y) < 26 ? i : -1; renderNote(); if (sel >= 0) seek(S.notes[sel].t); dirty = true;
    };
    if (edge && !playing) { const fixed = edge === 'A' ? S.B : S.A; return { tap, move: (v) => setLoop(fixed, T(v), { on: S.loop }), end: () => setLoop(S.A, S.B, { snap: true }) }; }
    const was = playing;
    return { tap, move: (_, dx) => { if (pinch) return; if (playing) stop(); seek(p0 - dx / pps); }, end: () => { if (was) play(); } };
  });
  /* dwa palce / kółko: skala czasu */
  const fingers = new Map();
  tab.addEventListener('pointerdown', (e) => { fingers.set(e.pointerId, e.clientX); if (fingers.size === 2) { const [a, b] = [...fingers.values()]; pinch = { d: Math.max(20, Math.abs(a - b)), pps }; } });
  tab.addEventListener('pointermove', (e) => { if (!fingers.has(e.pointerId)) return; fingers.set(e.pointerId, e.clientX); if (pinch && fingers.size === 2) { const [a, b] = [...fingers.values()]; pps = clamp(pinch.pps * Math.abs(a - b) / pinch.d, 40, 480); dirty = true; } });
  for (const t of ['pointerup', 'pointercancel']) tab.addEventListener(t, (e) => { fingers.delete(e.pointerId); if (!fingers.size) setTimeout(() => { pinch = null; }); });
  tab.addEventListener('wheel', (e) => { if (!S || !buf) return; e.preventDefault(); if (e.ctrlKey || Math.abs(e.deltaY) > Math.abs(e.deltaX)) { pps = clamp(pps * Math.exp(-e.deltaY * 0.002), 40, 480); dirty = true; } else seek(here() + e.deltaX / pps); }, { passive: false });

  /* ---------- poprawianie nut ---------- */
  function renderNote() {
    const n = S && S.notes && S.notes[sel]; $('noteRow').hidden = !n; $('loopRow').hidden = !!n;
    if (n) $('fretVal').textContent = place(n.p).f; dirty = true;
  }
  function edited() { drawUsed(); shown = ''; renderNote(); save(); }
  function moveFret(d) { const n = S.notes[sel]; if (!n) return; n.p = clamp(n.p + d, -S.lower, FRETS); n.c = null; edited(); }
  $('fretDown').onclick = () => moveFret(-1); $('fretUp').onclick = () => moveFret(1);
  $('delNote').onclick = () => { S.notes.splice(sel, 1); sel = -1; edited(); };
  $('noteDone').onclick = () => { sel = -1; renderNote(); };
  $('splitNote').onclick = () => {
    const n = S.notes[sel], p = here(), t = p > n.t + 0.04 && p < n.t + n.d - 0.04 ? p : n.t + n.d / 2; if (n.d < 0.08) return;
    const hits = n.hits || []; const b = { t, d: n.t + n.d - t, p: n.p, c: n.c, hits: hits.filter((h) => h >= t) };
    n.d = t - n.t; n.hits = hits.filter((h) => h < t); S.notes.splice(sel + 1, 0, b); sel++; edited();
  };

  /* ---------- tempo i tonika ---------- */
  function setTempo(v) { if (!S) return; if (playing) { pos = here(); } S.tempo = clamp(Math.round(v), 25, 150); if (node) sendSound(); renderDials(); save(); }
  /* tonika = dźwięk pustej struny; pierwszy krok wyrównuje do stroju A = 440 */
  function setTonic(shift) { if (!S || S.open == null) return; S.shift = clamp(shift, -12, 12); sendSound(); renderDials(); shown = ''; dirty = true; save(); }
  function stepTonic(d) { if (!S || S.open == null) return; const m = S.open + S.shift, r = Math.round(m); setTonic((Math.abs(m - r) < 0.02 ? r + d : d > 0 ? Math.ceil(m) : Math.floor(m)) - S.open); }
  function pitchLabel(m) { const r = Math.round(m), c = Math.round((m - r) * 100); return noteName(r) + (Math.abs(c) >= 3 ? ' ' + cents(c) : ''); }
  function renderDials() {
    $('tempo').textContent = S.tempo;
    $('tonic').textContent = S.open == null ? '–' : noteName(Math.round(S.open + S.shift));
    $('tonicReset').textContent = S.open == null ? '–' : pitchLabel(S.open);
    $('openVal').textContent = S.open == null ? '–' : pitchLabel(tuning.open);
    document.querySelectorAll('#lower button').forEach((b) => b.setAttribute('aria-pressed', +b.dataset.v === tuning.lower));
  }
  function hold(id, fn) {
    const b = $(id); let t = 0;
    b.addEventListener('pointerdown', () => { clearTimeout(t); const rep = () => { fn(); t = setTimeout(rep, 110); }; t = setTimeout(rep, 450); });
    for (const e of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(e, () => { clearTimeout(t); });
    b.addEventListener('click', fn);
  }
  hold('tempoDown', () => S && setTempo(Math.ceil(S.tempo / 5) * 5 - 5)); hold('tempoUp', () => S && setTempo(Math.floor(S.tempo / 5) * 5 + 5));
  hold('tonicDown', () => stepTonic(-1)); hold('tonicUp', () => stepTonic(1));
  $('tempoReset').onclick = () => setTempo(100); $('tonicReset').onclick = () => setTonic(0);
  function scrub(id, px, step) { const el = $(id); let y = null; el.addEventListener('pointerdown', (e) => { y = e.clientY; el.setPointerCapture(e.pointerId); }); el.addEventListener('pointermove', (e) => { if (y === null) return; const n = Math.trunc((y - e.clientY) / px); if (n) { y -= n * px; for (let i = 0; i < Math.abs(n); i++) step(Math.sign(n)); } }); for (const t of ['pointerup', 'pointercancel']) el.addEventListener(t, () => { y = null; }); }
  scrub('tempo', 4, (d) => S && setTempo(S.tempo + d)); scrub('tonic', 16, stepTonic);

  /* ---------- strój w nagraniu ---------- */
  let tuning = { open: null, lower: 7 };
  $('openTune').onclick = () => { if (!S || S.open == null) return; tuning = { open: S.open, lower: S.lower }; renderDials(); $('tune').hidden = false; };
  $('openDown').onclick = () => { tuning.open = Math.max(36, tuning.open - 1); renderDials(); }; $('openUp').onclick = () => { tuning.open = Math.min(76, tuning.open + 1); renderDials(); };
  $('lower').onclick = (e) => { const v = +e.target.dataset.v; if (v) { tuning.lower = v; renderDials(); } };
  const redo = (t) => { $('tune').hidden = true; if (S.shift && t.open != null) S.shift = clamp(S.open + S.shift - t.open, -12, 12); sendSound(); analyse(t); };
  $('apply').onclick = () => redo({ ...tuning }); $('auto').onclick = () => redo({});

  /* ---------- wideo: przybliżenie na gryf ---------- */
  const view = { s: 1, x: 0, y: 0 }, vbox = $('videoBox'), touch = new Map(); let lastTap = 0;
  function applyView() { const w = vbox.clientWidth, h = vbox.clientHeight, m = (view.s - 1) / 2; view.x = clamp(view.x, -w * m, w * m); view.y = clamp(view.y, -h * m, h * m); video.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.s * (S && S.mirror ? -1 : 1)},${view.s})`; }
  function zoomAt(k, cx, cy) { const r = vbox.getBoundingClientRect(), x = cx - r.left - r.width / 2, y = cy - r.top - r.height / 2, s = clamp(view.s * k, 1, 6), q = s / view.s; view.x = x - (x - view.x) * q; view.y = y - (y - view.y) * q; view.s = s; applyView(); }
  vbox.addEventListener('wheel', (e) => { e.preventDefault(); zoomAt(Math.exp(-e.deltaY * 0.002), e.clientX, e.clientY); }, { passive: false });
  vbox.addEventListener('pointerdown', (e) => { if (e.target.closest('button')) return; vbox.setPointerCapture(e.pointerId); touch.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY }); });
  vbox.addEventListener('pointermove', (e) => {
    const t = touch.get(e.pointerId); if (!t) return; const all = [...touch.values()];
    if (all.length === 2) { const o = all.find((q) => q !== t), d0 = Math.hypot(t.x - o.x, t.y - o.y), d1 = Math.hypot(e.clientX - o.x, e.clientY - o.y); zoomAt(d1 / Math.max(10, d0), (e.clientX + o.x) / 2, (e.clientY + o.y) / 2); view.x += (e.clientX - t.x) / 2; view.y += (e.clientY - t.y) / 2; } else { view.x += e.clientX - t.x; view.y += e.clientY - t.y; }
    t.x = e.clientX; t.y = e.clientY; applyView();
  });
  vbox.addEventListener('pointerup', (e) => { const t = touch.get(e.pointerId); touch.delete(e.pointerId); if (!t || touch.size || Math.hypot(t.x - t.x0, t.y - t.y0) > 8) return; if (e.timeStamp - lastTap < 320) { if (view.s > 1.05) { view.s = 1; applyView(); } else zoomAt(2.5, e.clientX, e.clientY); lastTap = 0; } else lastTap = e.timeStamp; });
  vbox.addEventListener('pointercancel', (e) => touch.delete(e.pointerId));
  $('mirror').onclick = () => { S.mirror = !S.mirror; renderAll(); save(); };

  /* ---------- lista nagrań ---------- */
  async function renderLib() {
    const list = ((await idb('meta', 'readonly', (s) => s.getAll())) || []).sort((a, b) => b.added - a.added), box = $('libList'); box.textContent = '';
    if (!list.length) { const p = document.createElement('li'); p.className = 'note'; p.style.padding = '14px 0'; p.textContent = 'Tu pojawią się otwarte nagrania.'; box.append(p); }
    list.forEach((m, i) => {
      const li = document.createElement('li'), b = document.createElement('button'), n = document.createElement('span'), nm = document.createElement('span'), sm = document.createElement('small'), k = document.createElement('span'), del = document.createElement('button');
      n.className = 'n'; n.textContent = String(i + 1).padStart(2, '0'); nm.className = 'nm'; nm.textContent = m.name; k.className = 'm'; k.textContent = m.open == null ? '' : noteName(Math.round(m.open));
      sm.textContent = m.loops.length ? `fragmenty: ${m.loops.length}` : ''; nm.append(sm); b.append(n, nm, k); if (S && S.id === m.id) b.setAttribute('aria-current', 'true');
      b.onclick = async () => { $('lib').hidden = true; if (S && S.id === m.id) { if (app.dataset.state === 'empty') $('openNew').click(); return; } const f = await idb('blobs', 'readonly', (s) => s.get(m.id)); if (f) load(f, m); };
      del.className = 'del'; del.textContent = 'Usuń'; let sure = false;
      del.onclick = async () => { if (!sure) { sure = true; del.textContent = 'Na pewno?'; del.style.color = 'var(--red)'; return; } if (S && S.id === m.id) { stored = false; } await idb('blobs', 'readwrite', (s) => s.delete(m.id)); await idb('meta', 'readwrite', (s) => s.delete(m.id)); renderLib(); };
      li.append(b, del); box.append(li);
    });
  }
  $('openLib').onclick = async () => { if (saveT) saveNow(); await renderLib(); $('lib').hidden = false; };
  document.querySelectorAll('[data-close]').forEach((b) => { b.onclick = () => { b.closest('.sheet').hidden = true; }; });

  function renderAll() { shown = ''; renderDials(); renderLoop(); renderNote(); drawUsed(); applyView(); $('mirror').setAttribute('aria-pressed', !!S.mirror); dirty = true; }

  /* ---------- wejście ---------- */
  $('file').addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; openFile(f); });
  $('openNew').onclick = () => {
    if (app.dataset.state === 'open') { stop(); app.dataset.state = 'empty'; $('link').focus(); } else if (S) { app.dataset.state = 'open'; dirty = true; }
    $('openNew').textContent = S && app.dataset.state === 'empty' ? 'Wróć' : 'Otwórz';
  };
  $('linkForm').onsubmit = (e) => { e.preventDefault(); openLink($('link').value); };
  $('useCookies').onclick = () => openLink($('link').value, true);
  $('copyCmd').onclick = () => navigator.clipboard.writeText($('cmd').textContent).then(() => { $('copyCmd').textContent = 'Skopiowane'; }).catch(() => getSelection().selectAllChildren($('cmd')));
  addEventListener('paste', (e) => { if (e.target.closest && e.target.closest('input')) return; const u = tidy(e.clipboardData.getData('text')); if (u) { if (app.dataset.state === 'open') $('openNew').click(); $('link').value = u; openLink(u); } });
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', (e) => { e.preventDefault(); openFile(e.dataTransfer.files[0]); });
  addEventListener('resize', () => { applyView(); dirty = true; });
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { document.querySelectorAll('.sheet').forEach((s) => { s.hidden = true; }); if (S && sel >= 0) { sel = -1; renderNote(); } return; }
    if (!S || !buf || app.dataset.state !== 'open' || e.metaKey || e.ctrlKey || e.altKey || !$('lib').hidden || !$('tune').hidden) return;
    const edit = sel >= 0, k = {
      ' ': toggle, ArrowUp: () => (edit ? moveFret(1) : setTempo(S.tempo + 5)), ArrowDown: () => (edit ? moveFret(-1) : setTempo(S.tempo - 5)),
      ArrowLeft: () => seek(here() - 1), ArrowRight: () => seek(here() + 1), a: () => $('setA').click(), b: () => $('setB').click(), l: () => $('loop').click(),
      Home: () => $('back').click(), Delete: () => edit && $('delNote').click(), Backspace: () => edit && $('delNote').click(),
    }[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (k) { e.preventDefault(); if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); k(); }
  });

  buildNeck(); colors(); requestAnimationFrame(frame);
  (async () => { // link z adresu strony albo powrót do ostatniego nagrania
    const u = new URLSearchParams(location.search).get('url');
    if (u) { history.replaceState(null, '', location.pathname); $('link').value = u; return openLink(u); }
    const id = localStorage.getItem('tanbur-last'); if (!id) return;
    const [m, f] = await Promise.all([idb('meta', 'readonly', (s) => s.get(id)), idb('blobs', 'readonly', (s) => s.get(id))]);
    if (m && f && !S) load(f, m);
  })();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) addEventListener('load', () => navigator.serviceWorker.register('../sw.js').catch(() => {}));

  window.__tanbur = { get state() { return S; }, get playing() { return playing; }, here, video };
})();
