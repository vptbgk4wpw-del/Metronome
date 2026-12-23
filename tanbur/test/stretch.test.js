/* node tanbur/test/stretch.test.js */
'use strict';
const assert = require('assert');
const { Stretch } = require('../player-worklet.js'), D = require('../dsp.js'), { render, phrase } = require('./synth.js');
const SR = 48000;
function play(s, sec) { const out = new Float32Array(Math.ceil(sec * SR / 128) * 128), pos = []; for (let i = 0; i < out.length; i += 128) pos.push(s.render(out.subarray(i, i + 128)) / SR); return { out, pos }; }
function freq(x, a, b) { let n = 0, f = 0, l = 0; for (let i = a; i < b; i++) if (x[i - 1] < 0 && x[i] >= 0) { const t = i - x[i] / (x[i] - x[i - 1]); if (!n) f = t; l = t; n++; } return (n - 1) * SR / (l - f); }

// 1. tempo 100 %, tonika bez zmian: sygnał bez zmian
const noise = Float32Array.from({ length: SR * 2 }, (_, i) => Math.sin(i * i * 1e-5) * 0.5);
let s = new Stretch(SR); s.load(noise, new Float64Array(0));
let r = play(s, 1), err = 0, lag = 0;
for (let i = 5000; i < 40000; i++) err = Math.max(err, Math.abs(r.out[i] - noise[i + lag]));
console.log('przezroczystość, maks. błąd', err.toExponential(1)); assert(err < 1e-5);

// 2. wysokość i tempo niezależne
const sine = Float32Array.from({ length: SR * 4 }, (_, i) => 0.5 * Math.sin(2 * Math.PI * 440 * i / SR));
for (const [rate, st] of [[0.5, 0], [0.5, 3], [1, -5], [0.3, 7], [1.3, -2]]) {
  s = new Stretch(SR); s.load(sine, new Float64Array(0)); s.rate = rate; s.pitch = 2 ** (st / 12);
  r = play(s, 2); const f = freq(r.out, SR / 2, 1.8 * SR), cents = 1200 * Math.log2(f / 440) - 100 * st, end = r.pos[r.pos.length - 1];
  console.log(`tempo ${rate} tonika ${st}: odchyłka ${cents.toFixed(2)} c, położenie po 2 s: ${end.toFixed(3)} (cel ${(2 * rate).toFixed(3)})`);
  assert(Math.abs(cents) < 3 && Math.abs(end - 2 * rate) < 0.03);
}

// 3. pętla: równe okresy, bez wychodzenia poza zakres
s = new Stretch(SR); s.load(sine, new Float64Array(0)); s.loop = true; s.a = SR; s.b = 1.5 * SR; s.rate = 0.5; s.seek(SR);
r = play(s, 10); console.log('pętla 0,5 s przy 50 %: powtórzeń w 10 s:', s.wraps);
assert(s.wraps === 10 || s.wraps === 9); assert(r.pos.every((p) => p >= 0.99 && p < 1.55));

// 4. uderzenia przy 50 %: ta sama liczba, dwa razy większe odstępy
const truth = phrase({ seed: 21, count: 24 }), x = render({ notes: truth, open: 60, lower: 7 });
const d = D.decimate(x, SR), ons = D.onsets(d.x, d.sr);
for (const rate of [0.5, 0.35]) {
  s = new Stretch(SR); s.load(x, Float64Array.from(ons, (o) => o.t * SR)); s.rate = rate;
  r = play(s, x.length / SR / rate); const e = D.decimate(r.out, SR), all = D.onsets(e.x, e.sr), top = Math.max(...all.map((o) => o.s)), got = all.filter((o) => o.s > 0.25 * top);
  assert(r.out.every(Number.isFinite), 'NaN na wyjściu');
  const dev = ons.map((o) => Math.min(...got.map((g) => Math.abs(g.t - o.t / rate)))), late = dev.filter((v) => v > 0.06).length;
  console.log(`uderzenia przy ${rate}: ${ons.length} → ${got.length}, poza 60 ms: ${late}`);
  assert(late <= ons.length * 0.08 && got.length <= ons.length * 1.15);
}
