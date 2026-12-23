/* node tanbur/test/transcribe.test.js */
'use strict';
const D = require('../dsp.js'), { render, phrase } = require('./synth.js');
const cases = [
  { name: 'C4 kwinta', open: 60, lower: 7, seed: 1 },
  { name: 'B3 -30c kwarta', open: 58.7, lower: 5, seed: 2 },
  { name: 'D4 kwarta szybko', open: 62, lower: 5, seed: 3, speed: 0.13 },
  { name: 'A3 +20c kwinta wolno', open: 57.2, lower: 7, seed: 4, speed: 0.4 },
  { name: 'G3 kwarta chromat.', open: 55, lower: 5, seed: 5, scale: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14] },
  { name: 'C#4 bez burdonu', open: 61, lower: 7, seed: 6, drone: 0 },
  { name: 'C4 kwinta szum', open: 60, lower: 7, seed: 8, noise: 0.03 },
  { name: 'E4 kwarta pogłos', open: 64, lower: 5, seed: 9, reverb: 0.5 },
  { name: 'Bb3 kwinta mocny burdon', open: 58.3, lower: 7, seed: 10, drone: 1 },
  { name: 'C4 kwarta', open: 60, lower: 5, seed: 11 },
  { name: 'D4 kwinta', open: 62.1, lower: 7, seed: 12, speed: 0.16 },
  { name: 'G#3 kwinta, telefon', open: 56, lower: 7, seed: 14, hp: 230, drone: 0.9, min: 0.7 },
  { name: 'B3 kwarta, telefon', open: 59, lower: 5, seed: 15, hp: 230 },
  { name: 'F3 kwarta', open: 53, lower: 5, seed: 13 },
];
const { Worker, isMainThread, workerData, parentPort } = require('worker_threads');

function run(c) {
  const truth = phrase(c), x = render({ ...c, notes: truth });
  const t0 = Date.now(), pre = D.prepare(x, 48000), est = D.estimateOpen(pre.spec);
  const got = D.trackNotes(pre.spec, pre.onsets, c.open, c.lower);
  // zgodność: właściwy próg i początek w granicach 60 ms
  const used = new Set(); let ok = 0;
  for (const n of truth) { const j = got.findIndex((g, i) => !used.has(i) && g.p === n.p && Math.abs(g.t - n.t) < 0.06); if (j >= 0) { used.add(j); ok++; } }
  const P = ok / got.length, R = ok / truth.length, F = 2 * P * R / (P + R || 1);
  // odsetek czasu z właściwym progiem
  let hit = 0, tot = 0;
  for (const n of truth) for (let t = n.t + 0.005; t < n.t + n.d; t += 0.01) { tot++; const g = got.find((q) => t >= q.t && t < q.t + q.d); if (g && g.p === n.p) hit++; }
  const openOk = Math.abs(est.open - c.open) < 0.15 && (c.drone === 0 || est.lower === c.lower);
  const mix = {};
  if (process.env.DEBUG) for (const n of truth) for (let t = n.t + 0.005; t < n.t + n.d; t += 0.01) {
    const g = got.find((q) => t >= q.t && t < q.t + q.d), k = n.p + '→' + (g ? g.p : '-'); if (!g || g.p !== n.p) mix[k] = (mix[k] || 0) + 1;
  }
  return { fail: F < (c.min || 0.85) || (!openOk && c.drone !== 0),
    line: [c.name.padEnd(24), 'F1', F.toFixed(2), 'P', P.toFixed(2), 'R', R.toFixed(2), 'czas', (hit / tot).toFixed(2),
      'strój', est.open.toFixed(2), '/' + c.lower + '→' + est.lower, openOk ? 'ok' : 'ŹLE', (Date.now() - t0) + 'ms/' + (x.length / 48000).toFixed(0) + 's'].join(' ')
      + (process.env.DEBUG ? '\n    ' + Object.entries(mix).sort((a, b) => b[1] - a[1]).slice(0, 8).map((e) => e.join(':')).join('  ') : '') };
}

if (!isMainThread) parentPort.postMessage(run(workerData));
else {
  // przypadki niezależne: po jednym wątku na rdzeń
  const queue = cases.slice(), n = Math.min(queue.length, require('os').cpus().length);
  const next = () => {
    const c = queue.shift(); if (!c) return;
    new Worker(__filename, { workerData: c })
      .on('message', (r) => { console.log(r.line); if (r.fail) process.exitCode = 1; })
      .on('error', (e) => { console.error(c.name, e); process.exitCode = 1; })
      .on('exit', next);
  };
  for (let i = 0; i < n; i++) next();
}
