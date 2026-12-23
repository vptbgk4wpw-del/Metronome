/* Tanbur — analiza dźwięku: strój, wysokości, uderzenia, nuty.
   Zwykły skrypt bez zależności; działa w Web Workerze i w Node (testy). */
(function (root) {
  'use strict';

  const FRETS = 14;          // progi co pół tonu
  const HARM = 10;           // składowe w szablonie jednej wysokości
  const SPREAD = 5;          // półtony: jak szeroko uśrednia się barwę
  const FFT_N = 4096, WIN = 2048, FMAX = 4500;

  const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);
  const clamp01 = (x) => Math.max(0, Math.min(1, x));
  const ftom = (f) => 69 + 12 * Math.log2(f / 440);

  /* ---------- FFT (radix-2, w miejscu) ---------- */
  function makeFFT(n) {
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2), rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
    for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b); rev[i] = r; }
    return function (re, im) {
      for (let i = 0; i < n; i++) {
        const j = rev[i];
        if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
      }
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1, step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let j = 0, k = 0; j < half; j++, k += step) {
            const a = i + j, b = a + half;
            const tr = re[b] * cos[k] + im[b] * sin[k];
            const ti = im[b] * cos[k] - re[b] * sin[k];
            re[b] = re[a] - tr; im[b] = im[a] - ti;
            re[a] += tr; im[a] += ti;
          }
        }
      }
    };
  }
  const hann = (n) => Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n));

  /* ---------- zmniejszenie częstotliwości próbkowania do ok. 22–24 kHz ---------- */
  function decimate(x, sr) {
    const k = Math.max(1, Math.round(sr / 24000));
    if (k === 1) return { x, sr };
    const half = 12 * k, taps = new Float64Array(2 * half + 1);
    let sum = 0;
    for (let i = -half; i <= half; i++) {
      const t = i / k * 0.9;
      const s = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
      sum += taps[i + half] = s * (0.5 + 0.5 * Math.cos(Math.PI * i / (half + 1)));
    }
    const out = new Float32Array(Math.floor(x.length / k));
    for (let n = 0; n < out.length; n++) {
      let a = 0; const c = n * k;
      const lo = Math.max(-half, -c), hi = Math.min(half, x.length - 1 - c);
      for (let i = lo; i <= hi; i++) a += x[c + i] * taps[i + half];
      out[n] = a / sum;
    }
    return { x: out, sr: sr / k };
  }

  /* ---------- spektrogram ---------- */
  function spectrogram(x, sr, onProgress) {
    const dur = x.length / sr;
    const hop = Math.round(sr * Math.max(0.0125, dur / 24000)); // długie pliki: rzadsze ramki
    const bins = Math.min(FFT_N / 2, Math.ceil(FMAX / (sr / FFT_N)) + 2);
    const frames = Math.max(1, Math.floor(x.length / hop) + 1);
    const V = new Float32Array(frames * bins), energy = new Float32Array(frames);
    const w = hann(WIN), fft = makeFFT(FFT_N), re = new Float64Array(FFT_N), im = new Float64Array(FFT_N);
    for (let t = 0; t < frames; t++) {
      re.fill(0); im.fill(0);
      const s = t * hop - WIN / 2;
      for (let i = 0; i < WIN; i++) { const j = s + i; if (j >= 0 && j < x.length) re[i] = x[j] * w[i]; }
      fft(re, im);
      let e = 0;
      for (let b = 0; b < bins; b++) {
        const m = Math.hypot(re[b], im[b]) / (WIN / 4);
        V[t * bins + b] = m;
        if (b * sr / FFT_N > 100) e += m * m;
      }
      energy[t] = Math.sqrt(e);
      if (onProgress && t % 500 === 0) onProgress(t / frames);
    }
    return { V, frames, bins, hopSec: hop / sr, binHz: sr / FFT_N, energy };
  }

  /* ---------- uderzenia: przyrost widma w krótkim oknie ---------- */
  function onsets(x, sr) {
    const N = 512, hop = Math.round(sr * 0.005), bins = N / 2;
    const frames = Math.floor(x.length / hop);
    const w = hann(N), fft = makeFFT(N), re = new Float64Array(N), im = new Float64Array(N);
    let prev = new Float32Array(bins), prev2 = new Float32Array(bins);
    const flux = new Float32Array(frames);
    let peak = 0;
    for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
    const g = 200 / (peak || 1);
    for (let t = 0; t < frames; t++) {
      im.fill(0);
      const s = t * hop - N / 2;
      for (let i = 0; i < N; i++) { const j = s + i; re[i] = j >= 0 && j < x.length ? x[j] * w[i] : 0; }
      fft(re, im);
      const cur = new Float32Array(bins);
      let f = 0;
      for (let b = 2; b < bins; b++) {
        cur[b] = Math.log1p(g * Math.hypot(re[b], im[b]) / (N / 4));
        const d = cur[b] - prev2[b];
        if (d > 0) f += d;
      }
      flux[t] = f / bins;
      prev2 = prev; prev = cur;
    }
    const out = [], R = 24;
    const sorted = Float32Array.from(flux).sort();
    const top = sorted[Math.floor(sorted.length * 0.98)] || 0;
    for (let t = 1; t < frames - 1; t++) {
      if (flux[t] < flux[t - 1] || flux[t] <= flux[t + 1]) continue;
      let sum = 0, n = 0, max = true;
      for (let k = Math.max(0, t - R); k <= Math.min(frames - 1, t + R); k++) {
        sum += flux[k]; n++;
        if (Math.abs(k - t) <= 7 && flux[k] > flux[t]) max = false;
      }
      if (max && flux[t] > 1.5 * sum / n + 0.08 * top) out.push({ t: t * hop / sr, s: flux[t] / (top || 1) });
    }
    return out;
  }

  /* ---------- NMF z szablonami harmonicznymi ----------
     Każda wysokość to grzebień składowych; wagi składowych uczą się z nagrania,
     ale energia nigdy nie wychodzi poza grzebień. Tak oddziela się melodię od burdonu. */
  function harmonicNMF(spec, pitches, frameIdx, iters, onProgress, own) {
    const { V, bins, binHz } = spec, P = pitches.length, T = frameIdx.length;
    const idx = [], wgt = [], shape = [], harm = [];
    const lobe = (2 * FFT_N / WIN);
    pitches.forEach((m) => {
      const f0 = mtof(m), a = [], b = [], hh = [];
      for (let h = 1; h <= HARM; h++) {
        const c = f0 * h * Math.sqrt(1 + 0.00006 * h * h) / binHz;
        const wide = lobe + 0.008 * c, from = a.length;
        let s = 0;
        for (let k = Math.ceil(c - wide); k <= c + wide; k++) {
          if (k < 1 || k >= bins) continue;
          const q = 0.5 + 0.5 * Math.cos(Math.PI * (k - c) / wide) + 1e-6;
          a.push(k); b.push(q); hh.push(h - 1); s += q;
        }
        for (let i = from; i < b.length; i++) b[i] /= s;
      }
      idx.push(Int32Array.from(a)); shape.push(Float64Array.from(b)); harm.push(Uint8Array.from(hh)); wgt.push(new Float64Array(a.length));
    });
    // barwa (wagi składowych) wspólna dla sąsiednich wysokości: rzadka nuta nie nauczy się cudzych składowych
    const env = pitches.map(() => Float64Array.from({ length: HARM }, (_, h) => Math.pow(0.72, h)));
    const build = () => pitches.forEach((_, p) => {
      const w = wgt[p], e = env[p]; let z = 0;
      for (let i = 0; i < w.length; i++) z += w[i] = shape[p][i] * e[harm[p][i]];
      for (let i = 0; i < w.length; i++) w[i] /= z;
    });
    build();
    const H = new Float32Array(P * T).fill(0.1);
    const ratio = new Float64Array(bins), est = new Float64Array(bins);
    for (let it = 0; it < iters; it++) {
      const learn = it >= 6 && it < iters - 4;
      const num = learn ? wgt.map((w) => new Float64Array(w.length)) : null;
      for (let t = 0; t < T; t++) {
        est.fill(1e-7);
        for (let p = 0; p < P; p++) {
          const h = H[p * T + t]; if (h < 1e-9) continue;
          const I = idx[p], w = wgt[p];
          for (let i = 0; i < I.length; i++) est[I[i]] += h * w[i];
        }
        const off = frameIdx[t] * bins;
        for (let b = 0; b < bins; b++) ratio[b] = Math.pow(V[off + b], 0.8) / est[b];
        for (let p = 0; p < P; p++) {
          const h = H[p * T + t]; if (h < 1e-9) continue;
          const I = idx[p], w = wgt[p]; let a = 0;
          for (let i = 0; i < I.length; i++) a += w[i] * ratio[I[i]];
          H[p * T + t] = h * a;
          if (learn) { const n = num[p]; for (let i = 0; i < I.length; i++) n[i] += h * w[i] * ratio[I[i]]; }
        }
      }
      if (learn) {
        const got = pitches.map((_, p) => { const g = new Float64Array(HARM), n = num[p]; for (let i = 0; i < n.length; i++) g[harm[p][i]] += n[i]; return g; });
        pitches.forEach((m, p) => {
          const g = new Float64Array(HARM); let s = 0;
          pitches.forEach((m2, q) => { const k = p === q ? 1 : p === own || q === own ? 0 : Math.exp(-0.5 * ((m - m2) / SPREAD) ** 2); for (let h = 0; h < HARM; h++) g[h] += k * got[q][h]; });
          for (let h = 0; h < HARM; h++) s += g[h];
          if (s > 0) for (let h = 0; h < HARM; h++) env[p][h] = g[h] / s + 0.002;
        });
        build();
      }
      if (onProgress) onProgress((it + 1) / iters);
    }
    return H;
  }

  /* wierzchołek widma w pobliżu częstotliwości f (interpolacja paraboliczna) */
  function peakNear(spec, t, f, cents) {
    const { V, bins, binHz } = spec, off = t * bins;
    const r = Math.pow(2, cents / 1200);
    let lo = Math.max(1, Math.floor(f / r / binHz)), hi = Math.min(bins - 2, Math.ceil(f * r / binHz)), k = lo;
    for (let b = lo; b <= hi; b++) if (V[off + b] > V[off + k]) k = b;
    const y0 = V[off + k - 1], y1 = V[off + k], y2 = V[off + k + 1];
    if (y1 < y0 || y1 < y2 || y1 <= 0) return null;
    const a = Math.log(y0 + 1e-12), b = Math.log(y1 + 1e-12), c = Math.log(y2 + 1e-12);
    const d = a - 2 * b + c;
    return { f: (k + (d ? 0.5 * (a - c) / d : 0)) * binHz, a: y1 };
  }

  function loudFrames(spec, step) {
    const e = Float32Array.from(spec.energy).sort(), ref = e[Math.floor(e.length * 0.9)] || 0;
    const out = [];
    for (let t = 0; t < spec.frames; t += step) if (spec.energy[t] > ref * 0.12) out.push(t);
    return { idx: out, ref };
  }

  /* odchyłka stroju nagrania od A=440, w półtonach (−0,5…0,5) */
  function tuningOffset(spec) {
    const { V, bins, binHz } = spec, { idx } = loudFrames(spec, 3);
    let sx = 0, sy = 0;
    for (const t of idx) {
      const off = t * bins; let mx = 0;
      const lo = Math.ceil(180 / binHz), hi = Math.floor(1000 / binHz);
      for (let b = lo; b < hi; b++) mx = Math.max(mx, V[off + b]);
      for (let b = lo; b < hi; b++) {
        const y = V[off + b];
        if (y < mx * 0.2 || y < V[off + b - 1] || y <= V[off + b + 1]) continue;
        const p = peakNear(spec, t, b * binHz, 5); if (!p) continue;
        const a = 2 * Math.PI * ftom(p.f);
        sx += Math.sqrt(p.a) * Math.cos(a); sy += Math.sqrt(p.a) * Math.sin(a);
      }
    }
    return Math.atan2(sy, sx) / (2 * Math.PI);
  }

  /* odstęp niższej struny z jej alikwotów 5, 7 i 9: telefony obcinają bas, więc tonu podstawowego często nie ma,
     a te alikwoty nie pokrywają się z żadnym progiem */
  function droneTrace(spec, idx, m) {
    let sum = 0;
    for (const h of [5, 7, 9]) {
      const f = mtof(m) * h; let hit = 0;
      for (const t of idx) { const q = peakNear(spec, t, f, 45); if (q && Math.abs(1200 * Math.log2(q.f / f)) < 15) hit++; }
      sum += hit / idx.length / 3;
    }
    return sum;
  }

  /* pusta struna melodyczna + odstęp niższej struny */
  function estimateOpen(spec) {
    const off = tuningOffset(spec);
    const step = Math.max(2, Math.floor(spec.frames / 1500));
    const { idx } = loudFrames(spec, step);
    const LO = 38, HI = 86, pitches = [];
    for (let m = LO; m <= HI; m++) pitches.push(m + off);
    if (idx.length < 5) return { open: 60, lower: 7, off: 0 };
    const H = harmonicNMF(spec, pitches, idx, 24), T = idx.length;
    // oktawa za nisko: bez składowej podstawowej energia należy do wysokości o oktawę wyższej
    for (let p = 0; p + 12 < pitches.length; p++) {
      const b0 = Math.round(mtof(pitches[p]) / spec.binHz), b1 = Math.round(2 * mtof(pitches[p]) / spec.binHz);
      for (let t = 0; t < T; t++) {
        const o = idx[t] * spec.bins, V = spec.V;
        if (Math.max(V[o + b0 - 1], V[o + b0], V[o + b0 + 1]) < 0.15 * Math.max(V[o + b1 - 1], V[o + b1], V[o + b1 + 1])) {
          H[(p + 12) * T + t] += H[p * T + t]; H[p * T + t] = 0;
        }
      }
    }
    const mean = new Float64Array(pitches.length), cont = new Float64Array(pitches.length);
    for (let t = 0; t < T; t++) {
      let s = 1e-9;
      for (let p = 0; p < pitches.length; p++) s += H[p * T + t];
      for (let p = 0; p < pitches.length; p++) { const q = H[p * T + t] / s; mean[p] += q / T; if (q > 0.06) cont[p] += 1 / T; }
    }
    const at = (a, m) => (m >= LO && m <= HI ? a[m - LO] : 0);
    const trace = {};
    for (let m = 41; m <= 60; m++) trace[m] = clamp01((droneTrace(spec, idx, m + off) - 0.35) / 0.4);
    let best = null;
    for (let o = 48; o <= 65; o++) {
      let inside = 0, below = 0;
      for (let m = o; m <= o + FRETS; m++) inside += at(mean, m);
      for (let m = LO; m < o; m++) below += at(mean, m);
      for (const lower of [5, 7]) {
        const low = at(mean, o - lower);
        const drone = Math.max(clamp01(at(cont, o - lower)), trace[o - lower] || 0);
        const score = inside + low - 2.5 * (below - low) + 0.9 * drone + 0.35 * Math.min(1, at(cont, o) / 0.12);
        if (!best || score > best.score) best = { o, lower, score };
      }
    }
    return { open: best.o + off, lower: best.lower, off, mean: Array.from(mean), cont: Array.from(cont) };
  }

  /* ---------- nuty ---------- */
  function trackNotes(spec, ons, open, lower, onProgress) {
    // struna melodyczna: open … open+14; burdon: niższa struna i jej oktawa w dół
    const pitches = [];
    for (let k = 0; k <= FRETS; k++) pitches.push(open + k);
    pitches.push(open - lower, open - 12);
    const all = Array.from({ length: spec.frames }, (_, i) => i);
    const H = harmonicNMF(spec, pitches, all, 30, onProgress, FRETS + 1), T = spec.frames, S = FRETS + 1;
    const { ref } = loudFrames(spec, 1);

    // nuta musi mieć własny wierzchołek w widmie na częstotliwości podstawowej
    for (let t = 0; t < T; t++) {
      const o = t * spec.bins; let mx = 0;
      for (let b = Math.floor(mtof(open - 1) / spec.binHz); b < mtof(open + FRETS + 12) / spec.binHz && b < spec.bins; b++) mx = Math.max(mx, spec.V[o + b]);
      for (let k = 0; k <= FRETS; k++) {
        const q = peakNear(spec, t, mtof(open + k), 45);
        if (!q || q.a < 0.05 * mx) H[k * T + t] *= 0.25;
      }
    }
    // próg 0–2 i 12–14 dzieli oktawa: rozstrzyga składowa podstawowa niższej nuty albo (gdy telefon obciął bas) jej piąty alikwot
    for (let k = 0; k + 12 <= FRETS; k++) {
      const b0 = Math.round(mtof(open + k) / spec.binHz), b1 = Math.round(2 * mtof(open + k) / spec.binHz);
      const [b4, b5, b6] = [4, 5, 6].map((h) => Math.round(h * mtof(open + k) / spec.binHz));
      const amp = (t, b) => Math.max(spec.V[t * spec.bins + b - 1], spec.V[t * spec.bins + b], spec.V[t * spec.bins + b + 1]);
      for (let t = 0; t < T; t++) {
        const lo = k * T + t, hi = (k + 12) * T + t;
        if (amp(t, b0) > 0.3 * amp(t, b1) || (amp(t, b0) > 0.08 * amp(t, b1) && amp(t, b5) > 0.4 * Math.max(amp(t, b4), amp(t, b6)))) { H[lo] += H[hi]; H[hi] = 0; }
      }
    }

    // druga i trzecia składowa burdonu wypadają dokładnie na progach 12−lower i 19−lower:
    // liczy się tylko to, czego burdon sam nie tłumaczy
    for (const [q, h, floor] of [[12 - lower, 2, 0.45], [19 - lower, 3, 0.65]]) {
      if (q > FRETS) continue;
      const f = mtof(open - lower), b1 = Math.round(h * f / spec.binHz), r = [];
      const amp = (t, b) => Math.max(spec.V[t * spec.bins + b - 1], spec.V[t * spec.bins + b], spec.V[t * spec.bins + b + 1]);
      // siła burdonu z tonu podstawowego i alikwotów, których nie daje żaden próg
      const parts = [1, 5, 7].map((k) => Math.round(k * f / spec.binHz)), base = (t) => parts.reduce((a, b) => a + amp(t, b), 1e-9);
      for (let t = 0; t < T; t++) if (spec.energy[t] > ref * 0.12) r.push(amp(t, b1) / base(t));
      r.sort((a, b) => a - b);
      const R = 1.3 * (r[Math.floor(r.length * 0.25)] || 0);
      for (let t = 0; t < T; t++) H[q * T + t] *= floor + (1 - floor) * Math.max(0, 1 - R * base(t) / (amp(t, b1) + 1e-9));
    }

    const near = new Float32Array(T);
    for (const o of ons) {
      const c = o.t / spec.hopSec;
      for (let t = Math.max(0, Math.floor(c - 3)); t <= Math.min(T - 1, c + 4); t++) near[t] = 1;
    }
    // Viterbi: S wysokości + cisza
    const REST = S, NS = S + 1;
    let score = new Float64Array(NS); const back = new Uint8Array(T * NS);
    for (let t = 0; t < T; t++) {
      let sum = 1e-9;
      for (let p = 0; p < S; p++) sum += H[p * T + t];
      const quiet = spec.energy[t] < ref * 0.06;
      let bi = 0; for (let s = 1; s < NS; s++) if (score[s] > score[bi]) bi = s;
      const cost = near[t] ? 0.55 : 1.6;
      const nx = new Float64Array(NS);
      for (let s = 0; s < NS; s++) {
        const stay = score[s], sw = score[bi] - cost;
        const from = stay >= sw ? s : bi;
        back[t * NS + s] = from;
        const em = s === REST ? (quiet ? 1.2 : 0.02) : quiet ? 0 : H[s * T + t] / sum * (s === 0 ? 0.85 : 1);
        nx[s] = Math.max(stay, sw) + em;
      }
      score = nx;
    }
    let s = 0; for (let k = 1; k < NS; k++) if (score[k] > score[s]) s = k;
    const path = new Uint8Array(T);
    for (let t = T - 1; t >= 0; t--) { path[t] = s; s = back[t * NS + s]; }

    // odcinki o stałej wysokości, początek przyciągnięty do uderzenia
    const segs = [];
    for (let t = 0; t < T;) {
      let e = t; while (e < T && path[e] === path[t]) e++;
      if (path[t] !== REST) segs.push({ p: path[t], a: t * spec.hopSec, b: e * spec.hopSec });
      t = e;
    }
    const snap = (x, r) => {
      let best = null; for (const o of ons) { const d = Math.abs(o.t - x); if (d <= r && (!best || d < Math.abs(best.t - x))) best = o; }
      return best ? best.t : x;
    };
    segs.forEach((g, i) => {
      const a = snap(g.a, 0.06), prev = segs[i - 1];
      if (prev && Math.abs(prev.b - g.a) < 1e-6) prev.b = Math.max(prev.a, a);
      g.a = a;
    });

    // powtórzone uderzenia: osobne nuty, a szybkie tremolo (szorr) — jedna nuta z kreskami
    const notes = [];
    for (const g of segs) {
      if (g.b - g.a < 0.04) continue;
      const hits = ons.filter((o) => o.t > g.a + 0.035 && o.t < g.b - 0.03).map((o) => o.t);
      const all = [g.a].concat(hits);
      let i = 0;
      while (i < all.length) {
        let j = i;
        while (j + 1 < all.length && all[j + 1] - all[j] < 0.15) j++;
        const end = j + 1 < all.length ? all[j + 1] : g.b;
        if (j - i >= 2) notes.push({ t: all[i], d: end - all[i], p: g.p, hits: all.slice(i, j + 1) });
        else for (let k = i; k <= j; k++) { const e = k + 1 < all.length ? all[k + 1] : g.b; notes.push({ t: all[k], d: e - all[k], p: g.p, hits: [all[k]] }); }
        i = j + 1;
      }
    }
    // odchyłka w centach od próg = pół tonu
    for (const n of notes) {
      const a = Math.ceil((n.t + 0.03) / spec.hopSec), b = Math.max(a + 1, Math.floor((n.t + Math.min(n.d, 0.5)) / spec.hopSec)), v = [];
      for (let t = a; t < b && t < T; t++) {
        for (const h of [1, 2]) { const q = peakNear(spec, t, mtof(open + n.p) * h, 45); if (q) v.push(100 * (ftom(q.f / h) - open - n.p)); }
      }
      v.sort((x, y) => x - y);
      n.c = v.length ? Math.round(v[v.length >> 1]) : 0;
    }
    return notes;
  }

  /* przygotowanie (raz na plik), potem nuty dla dowolnego stroju */
  function prepare(samples, sampleRate, onProgress) {
    const d = decimate(samples, sampleRate);
    const spec = spectrogram(d.x, d.sr, onProgress);
    return { spec, onsets: onsets(d.x, d.sr) };
  }

  const api = { FRETS, mtof, ftom, prepare, estimateOpen, trackNotes, onsets, decimate };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.TanburDSP = api;
})(typeof self !== 'undefined' ? self : this);
