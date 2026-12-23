/* Syntetyczny tanbur (Karplus–Strong) ze znanymi nutami: do testów transkrypcji. */
'use strict';
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);

function rng(seed) { return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }; }

/* jedna struna: lista {t, m} pobudza ten sam rezonator, więc nowa nuta gasi starą */
function string(out, sr, events, gain, end, rnd, bright) {
  events.forEach((e, i) => {
    const stop = Math.min(end, i + 1 < events.length ? events[i + 1].t : end);
    const N = sr / mtof(e.m), L = Math.floor(N - 0.5), fr = N - 0.5 - L;
    const buf = new Float64Array(L + 1); let lp = 0;
    for (let k = 0; k <= L; k++) { lp += bright * ((rnd() * 2 - 1) - lp); buf[k] = lp; }
    // punkt uderzenia: filtr grzebieniowy
    const pos = Math.max(1, Math.round(L * 0.13)), exc = buf.map((v, k) => v - 0.8 * buf[(k + L + 1 - pos) % (L + 1)]);
    let i0 = 0, last = 0; const a = Math.round(e.t * sr), b = Math.round(stop * sr), v = e.v || 1;
    const loss = Math.pow(0.001, 1 / (mtof(e.m) * 2.2));
    for (let n = a; n < b && n < out.length; n++) {
      const x0 = exc[i0], x1 = exc[(i0 + 1) % (L + 1)];
      const y = x0 * (1 - fr) + x1 * fr;
      out[n] += y * gain * v * Math.min(1, (b - n) / 60);
      exc[i0] = loss * (0.5 * y + 0.5 * last); last = y;
      i0 = (i0 + 1) % (L + 1);
    }
  });
}

/* notes: [{t, d, p, tremolo?}] — p = próg na strunie melodycznej */
function render({ notes, open, lower, sr = 48000, seed = 7, noise = 0.004, drone = 0.6, reverb = 0.2, hp = 0 }) {
  const rnd = rng(seed), end = notes[notes.length - 1].t + notes[notes.length - 1].d + 0.4;
  const out = new Float32Array(Math.ceil((end + 0.2) * sr));
  const mel = [], low = [];
  for (const n of notes) {
    const hits = n.tremolo ? Math.max(1, Math.round(n.d * n.tremolo)) : 1;
    for (let k = 0; k < hits; k++) {
      const t = n.t + k * n.d / hits, v = 0.8 + 0.3 * rnd();
      mel.push({ t, m: open + n.p, v });
      if (drone) low.push({ t: t + 0.006, m: open - lower, v });
    }
  }
  string(out, sr, mel, 0.5, end, rnd, 0.55);
  string(out, sr, mel.map((e) => ({ ...e, t: e.t + 0.002, m: e.m + 0.03 })), 0.5, end, rnd, 0.55); // podwójny chór
  if (drone) string(out, sr, low, drone, end, rnd, 0.4);
  if (reverb) for (const [ms, g] of [[31, 0.5], [47, 0.4], [73, 0.3], [113, 0.2]]) { const d = Math.round(ms * sr / 1000); for (let i = out.length - 1; i >= d; i--) out[i] += reverb * g * out[i - d]; }
  // mikrofon telefonu: filtr górnoprzepustowy (4 × jednobiegunowy)
  if (hp) for (let k = 0; k < 4; k++) { const a = Math.exp(-2 * Math.PI * hp / sr); let px = 0, y = 0; for (let i = 0; i < out.length; i++) { const v = out[i]; y = a * (y + v - px); px = v; out[i] = y; } }
  let pk = 0; for (const v of out) pk = Math.max(pk, Math.abs(v));
  for (let i = 0; i < out.length; i++) out[i] = out[i] / pk * 0.8 + (rnd() * 2 - 1) * noise;
  return out;
}

/* losowa fraza krocząca po skali, z powtórzeniami i tremolem */
function phrase({ seed, count = 40, speed = 0.22, scale = [0, 2, 3, 5, 7, 8, 10, 12, 14] }) {
  const rnd = rng(seed), notes = []; let t = 0.3, i = Math.floor(rnd() * 4);
  for (let k = 0; k < count; k++) {
    const long = rnd() < 0.18, d = long ? speed * 3 : rnd() < 0.3 ? speed * 2 : speed;
    notes.push({ t, d, p: scale[i], tremolo: long ? 11 : 0 });
    t += d;
    i = Math.max(0, Math.min(scale.length - 1, i + [-2, -1, -1, 0, 1, 1, 2][Math.floor(rnd() * 7)]));
  }
  return notes;
}
module.exports = { render, phrase, rng };
