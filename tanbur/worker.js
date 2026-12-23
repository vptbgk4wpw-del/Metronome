/* Tanbur — analiza w tle, żeby interfejs nie zamierał. */
importScripts('dsp.js');
let pre = null, est = null;
onmessage = ({ data: m }) => {
  const say = (label, x) => postMessage({ id: m.id, progress: x, label });
  try {
    if (m.samples) {
      pre = TanburDSP.prepare(m.samples, m.sampleRate, (x) => say('Widmo', x));
      est = null;
    }
    if (!pre) throw new Error('brak nagrania');
    let { open, lower } = m;
    if (open == null) {
      if (!est) { say('Strój', 0); est = TanburDSP.estimateOpen(pre.spec); }
      open = est.open; lower = est.lower;
    }
    const notes = TanburDSP.trackNotes(pre.spec, pre.onsets, open, lower, (x) => say('Nuty', x));
    postMessage({ id: m.id, open, lower, notes, onsets: pre.onsets.map((o) => o.t) });
  } catch (e) { postMessage({ id: m.id, error: String(e && e.message || e) }); }
};
