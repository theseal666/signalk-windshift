// Shared helpers for the windshift benchmark: circular statistics, signal
// generation, a non-causal reference extreme finder and a periodogram.
// Nothing here imports the plugin, so the reference is independent of the
// code under test.

const D2R = Math.PI / 180;
const R2D = 180 / Math.PI;

function normalize(diff) {
  while (diff > Math.PI) diff -= 2 * Math.PI;
  while (diff < -Math.PI) diff += 2 * Math.PI;
  return diff;
}

function normalize2pi(a) {
  return ((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
}

// Unwrap a wrapped-radian series into a continuous degree series.
function unwrapDeg(values) {
  const out = [values[0] * R2D];
  for (let i = 1; i < values.length; i++) {
    out.push(out[i - 1] + normalize(values[i] - values[i - 1]) * R2D);
  }
  return out;
}

// Deterministic PRNG so every run of the benchmark is reproducible.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function gauss(rand) {
  const u = Math.max(rand(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

// Centred moving average over a half-width of `half` samples.
function smooth(series, half) {
  const out = [];
  for (let i = 0; i < series.length; i++) {
    const a = Math.max(0, i - half);
    const b = Math.min(series.length - 1, i + half);
    let sum = 0;
    for (let k = a; k <= b; k++) sum += series[k];
    out.push(sum / (b - a + 1));
  }
  return out;
}

// Non-causal reference extreme finder. Same zigzag idea as the plugin but it
// is allowed to look forward, so it marks where the extremes really were
// rather than where a causal detector could first confirm them. `prominence`
// is in degrees.
function referenceExtremes(times, deg, prominence) {
  const out = [];
  let dir = 0;
  let candV = deg[0];
  let candT = times[0];
  for (let i = 1; i < deg.length; i++) {
    const v = deg[i];
    if (dir === 0) {
      if (v - candV >= prominence) dir = 1;
      else if (candV - v >= prominence) dir = -1;
      if (dir !== 0) { candV = v; candT = times[i]; }
      else if ((dir === 0 && v > candV) || (dir === 0 && v < candV)) { /* keep */ }
      continue;
    }
    if (dir === 1) {
      if (v >= candV) { candV = v; candT = times[i]; }
      else if (candV - v >= prominence) {
        out.push({ t: candT, v: candV, kind: "peak" });
        dir = -1; candV = v; candT = times[i];
      }
    } else {
      if (v <= candV) { candV = v; candT = times[i]; }
      else if (v - candV >= prominence) {
        out.push({ t: candT, v: candV, kind: "trough" });
        dir = 1; candV = v; candT = times[i];
      }
    }
  }
  return out;
}

// Least-squares linear detrend of an { t, y } series.
function detrend(times, deg) {
  const n = deg.length;
  const t0 = times[0];
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) { sx += (times[i] - t0) / 1000; sy += deg[i]; }
  const mx = sx / n, my = sy / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) {
    const x = (times[i] - t0) / 1000 - mx;
    num += x * (deg[i] - my); den += x * x;
  }
  const slope = den < 1e-9 ? 0 : num / den;
  return deg.map((y, i) => y - (my + slope * ((times[i] - t0) / 1000 - mx)));
}

// Lomb-Scargle periodogram over candidate periods in seconds. Handles the
// uneven sampling that real station feeds have. Returns the best period and a
// significance score (peak power over median power).
function dominantPeriod(times, deg, minP, maxP) {
  const y = detrend(times, deg);
  const n = y.length;
  if (n < 12) return null;
  const mean = y.reduce((a, b) => a + b, 0) / n;
  const yc = y.map((v) => v - mean);
  const varY = yc.reduce((a, v) => a + v * v, 0) / n;
  if (varY < 1e-9) return null;
  const t = times.map((v) => (v - times[0]) / 1000);

  const powers = [];
  for (let p = minP; p <= maxP; p += Math.max(2, p * 0.01)) {
    const w = (2 * Math.PI) / p;
    let ss = 0, sc = 0;
    for (let i = 0; i < n; i++) { ss += Math.sin(2 * w * t[i]); sc += Math.cos(2 * w * t[i]); }
    const tau = Math.atan2(ss, sc) / (2 * w);
    let num1 = 0, den1 = 0, num2 = 0, den2 = 0;
    for (let i = 0; i < n; i++) {
      const c = Math.cos(w * (t[i] - tau));
      const s = Math.sin(w * (t[i] - tau));
      num1 += yc[i] * c; den1 += c * c;
      num2 += yc[i] * s; den2 += s * s;
    }
    const pw = 0.5 * ((num1 * num1) / Math.max(den1, 1e-9) + (num2 * num2) / Math.max(den2, 1e-9)) / varY;
    powers.push({ p, pw });
  }
  powers.sort((a, b) => b.pw - a.pw);
  const best = powers[0];
  const sorted = powers.map((x) => x.pw).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 1e-9;
  return { period: best.p, power: best.pw, snr: best.pw / median };
}

function pct(arr, q) {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))));
  return s[i];
}

function mean(arr) {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : NaN;
}

module.exports = {
  D2R, R2D, normalize, normalize2pi, unwrapDeg, rng, gauss, smooth,
  referenceExtremes, detrend, dominantPeriod, pct, mean,
};
