/* Tanbur — odtwarzacz w AudioWorklecie: niezależne tempo i wysokość, dokładna pętla.
   WSOLA (nakładane ziarna dobierane korelacją), a potem zmiana wysokości przez przepróbkowanie.
   Uderzenia kostki/palców przechodzą bez rozciągania, więc atak nie „jąka się" przy wolnym tempie. */
(function () {
  'use strict';

  class Stretch {
    constructor(sr) {
      this.H = Math.round(sr * 0.0213) & ~1;       // pół ziarna
      this.S = Math.round(sr * 0.010);             // zakres dopasowania
      this.guard = Math.round(sr * 0.012);
      this.fade = new Float32Array(this.H);
      for (let i = 0; i < this.H; i++) this.fade[i] = 0.5 - 0.5 * Math.cos(Math.PI * (i + 0.5) / this.H);
      this.x = new Float32Array(0); this.ons = new Float64Array(0);
      this.rate = 1; this.pitch = 1; this.a = 0; this.b = 0; this.loop = false;
      this.out = new Float32Array(this.H + 4);     // ostatnie 4 próbki poprzedniego bloku + bieżący blok
      this.seek(0);
    }
    load(x, onsets) { this.x = x; this.setOnsets(onsets); this.b = x.length; this.a = 0; this.seek(0); }
    setOnsets(o) { this.ons = Float64Array.from(o, Math.round); } // indeksy muszą być całkowite
    seek(t) {
      this.T = t; this.first = this.silent = true; this.last = -1e9; this.g = 0;
      this.r = this.H + 4;                         // wymuś nowy blok
      this.t0 = t; this.ended = false; this.wraps = 0;
      this.out.fill(0);
    }
    at(i) { return i >= 0 && i < this.x.length ? this.x[i] : 0; }
    nextOnset(from) { // pierwsze uderzenie >= from
      const o = this.ons; let lo = 0, hi = o.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (o[m] < from) lo = m + 1; else hi = m; }
      return lo < o.length ? o[lo] : Infinity;
    }
    match(base, cont, max) { // najlepsze dopasowanie do naturalnej kontynuacji
      const { S, H, x } = this;
      let lo = Math.max(0, base - S), hi = Math.min(x.length - 2 * H - 1, base + S);
      hi = Math.min(hi, Math.max(max, this.last + this.guard));     // nie zahaczaj o następne uderzenie
      lo = Math.max(Math.min(lo, hi - S), this.last + this.guard);  // ani nie powtarzaj poprzedniego
      if (hi <= lo || cont < 0 || cont + H >= x.length) return Math.max(0, Math.min(base, hi));
      const score = (g, st) => { let c = 0, e = 1e-9; for (let i = 0; i < H; i += st) { const v = x[g + i]; c += v * x[cont + i]; e += v * v; } return c / Math.sqrt(e); };
      let best = lo, bs = -Infinity;
      for (let g = lo; g <= hi; g += 4) { const s = score(g, 4); if (s > bs) { bs = s; best = g; } }
      const c = best; bs = -Infinity;
      for (let g = Math.max(lo, c - 4); g <= Math.min(hi, c + 4); g++) { const s = score(g, 2); if (s > bs) { bs = s; best = g; } }
      return best;
    }
    block() {
      const { H, x, out, fade } = this;
      out[0] = out[H]; out[1] = out[H + 1]; out[2] = out[H + 2]; out[3] = out[H + 3];
      const prev = this.g, cont = prev + H;
      if (this.loop && this.T >= this.b) { this.T = this.a + (this.T - this.b) % Math.max(1, this.b - this.a); this.first = true; this.last = -1e9; this.wraps++; }
      else if (!this.loop && this.T >= x.length) this.ended = true;
      const T = Math.round(this.T), adv = this.rate / this.pitch;
      const o = this.nextOnset(this.T), left = (o - this.T) / adv; // ile próbek wyjścia do uderzenia
      let g;
      if (this.first) g = T;
      else if (adv === 1 && Math.abs(cont - this.T) < 1) g = cont;
      else if (left < 2 * H) g = Math.round(o - left);              // atak trafia dokładnie na swój czas, 1:1
      else g = this.match(Math.max(T, this.last + this.guard), cont, o - 2 * H - this.guard);
      if (g < 0) g = 0;
      if (left < H) this.last = o;
      for (let i = 0; i < H; i++) out[4 + i] = (this.silent ? 0 : this.at(cont + i) * (1 - fade[i])) + this.at(g + i) * fade[i];
      this.g = g; this.first = this.silent = false;
      this.t0 = this.T; this.T += H * this.rate / this.pitch;
      this.r -= H;
    }
    /* wypełnia dst, zwraca położenie w nagraniu (próbki) dla początku bloku */
    render(dst) {
      const { H } = this;
      let pos = null;
      for (let n = 0; n < dst.length; n++) {
        while (this.r >= H + 2) this.block();
        const k = Math.floor(this.r), f = this.r - k, o = this.out;
        if (pos === null) pos = this.t0 + Math.max(0, k - 3) * this.rate / this.pitch;
        const y0 = o[k - 1], y1 = o[k], y2 = o[k + 1], y3 = o[k + 2];
        const c1 = 0.5 * (y2 - y0), c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3, c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
        dst[n] = ((c3 * f + c2) * f + c1) * f + y1;
        this.r += this.pitch;
      }
      return pos;
    }
  }

  if (typeof registerProcessor === 'function') {
    registerProcessor('tanbur-player', class extends AudioWorkletProcessor {
      constructor() {
        super();
        this.s = new Stretch(sampleRate); this.on = false; this.gain = 0; this.n = 0; this.gen = 0;
        this.port.onmessage = ({ data: m }) => {
          const s = this.s;
          if (m.load) { s.load(m.load, m.onsets || []); this.on = false; }
          if (m.onsets && !m.load) s.setOnsets(m.onsets);
          if (m.rate) s.rate = m.rate;
          if (m.pitch) s.pitch = m.pitch;
          if ('loop' in m) { s.loop = m.loop; if (m.loop) { s.a = m.a; s.b = m.b; } }
          if ('seek' in m) { s.seek(m.seek); this.gen = m.gen; }
          if ('play' in m) this.on = m.play;
        };
      }
      process(_, outputs) {
        const ch = outputs[0], d = ch[0], s = this.s;
        if (!this.on && this.gain < 0.001) return true;
        const pos = s.render(d);
        for (let i = 0; i < d.length; i++) { this.gain += ((this.on ? 1 : 0) - this.gain) * 0.01; d[i] *= this.gain; }
        for (let c = 1; c < ch.length; c++) ch[c].set(d);
        if (this.on && (this.n++ % 6 === 0 || s.ended)) this.port.postMessage({ pos, time: currentTime, gen: this.gen, ended: s.ended });
        if (s.ended) this.on = false;
        return true;
      }
    });
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { Stretch };
})();
