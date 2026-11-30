// Three targeted sweeps that isolate single properties of the detector:
//   1. period ceiling      — longest oscillation it can lock onto
//   2. cadence sensitivity — prediction skill versus sample rate
//   3. discrimination      — certainty on real cycles versus on structureless wind

// ANALYZER=bench/baseline/windshiftAnalysis.v0.4.1.js runs the same benchmark
// against the pre-fix build, so every number here is a before/after pair.
const createAnalyzer = require(
  process.env.ANALYZER
    ? require("path").resolve(process.env.ANALYZER)
    : "../windshiftAnalysis.js"
);
const L = require("./lib.js");

const BASE = {
  buffer_timeout_s: 10,
  timeseries_timeout_s: 20 * 60,
  dynamic_window: true,
  auto_calibrate: false,
  shift_threshold_rad: 4 * L.D2R,
};

const T0 = Date.parse("2026-11-30T00:00:00Z");

function feed(signal, { cadenceS, durationS, settings }) {
  const analyzer = createAnalyzer();
  analyzer.config({ ...BASE, ...settings });
  const emitted = [];
  for (let s = 0; s <= durationS; s += cadenceS) {
    analyzer.appendWindDirection(
      L.normalize2pi(signal(s) * L.D2R),
      new Date(T0 + s * 1000).toISOString(),
      (m) => emitted.push({ s, m })
    );
  }
  return emitted;
}

function noisySine(period, amp, noiseDeg, seed) {
  const rand = L.rng(seed);
  return (s) => 240 + amp * Math.sin((2 * Math.PI * s) / period) + L.gauss(rand) * noiseDeg;
}

// 1. Period ceiling: the zigzag detector needs two same-type intervals inside
// a history window of 3 x timeseries_timeout_s, so the longest detectable
// period is tied to a setting (min_max_calc_time) that is nominally only
// about the min/max envelope.
function periodCeiling() {
  const rows = [];
  for (const minutes of [5, 10, 15, 20, 25, 30, 35, 40, 50, 60]) {
    const P = minutes * 60;
    const row = { periodMin: minutes };
    for (const win of [20, 60, 180]) {
      const emitted = feed(noisySine(P, 12, 1, 11), {
        cadenceS: 30,
        durationS: Math.max(6 * 3600, 12 * P),
        settings: { timeseries_timeout_s: win * 60 },
      });
      const locked = emitted.filter((e) => e.m.cyclePeriod > 0 && e.m.certainty > 0.5);
      row[`win${win}`] = {
        lockShare: emitted.length ? locked.length / emitted.length : 0,
        periodErr: locked.length
          ? L.pct(locked.map((e) => Math.abs(e.m.cyclePeriod - P) / P), 0.5)
          : null,
        falseGradientShare: emitted.length
          ? emitted.filter((e) => e.m.gradientDetected).length / emitted.length
          : 0,
      };
    }
    rows.push(row);
  }
  return rows;
}

// 2. Cadence sensitivity. The averaging buffer only flushes when a new sample
// arrives later than buffer_timeout_s after the oldest buffered one, so for
// feeds slower than the buffer the output cadence is twice the input interval.
function cadenceSweep() {
  const P = 600;
  const rows = [];
  for (const cadenceS of [1, 2, 5, 10, 15, 30, 60, 120]) {
    const emitted = feed(noisySine(P, 12, 1, 11), { cadenceS, durationS: 6 * 3600, settings: {} });
    const trueExt = [];
    for (let s = P / 4; s <= 6 * 3600; s += P / 2) trueExt.push(s);
    const errs = [];
    for (const e of emitted) {
      if (!(e.m.timeToNextShift > 0) || e.m.certainty <= 0.5) continue;
      const next = trueExt.find((x) => x > e.s);
      if (next === undefined) continue;
      errs.push(e.s + e.m.timeToNextShift - next);
    }
    const locked = emitted.filter((e) => e.m.cyclePeriod > 0 && e.m.certainty > 0.5);
    rows.push({
      inputCadenceS: cadenceS,
      outputCadenceS: emitted.length > 1 ? emitted[1].s - emitted[0].s : null,
      n: errs.length,
      maeS: errs.length ? L.mean(errs.map(Math.abs)) : null,
      biasS: errs.length ? L.mean(errs) : null,
      hitWithinQuarter: errs.length ? errs.filter((x) => Math.abs(x) <= P / 4).length / errs.length : null,
      periodErr: locked.length ? L.pct(locked.map((e) => Math.abs(e.m.cyclePeriod - P) / P), 0.5) : null,
    });
  }
  return rows;
}

// 3. Discrimination: how often `certainty` clears its thresholds on a genuine
// oscillation versus on wind with no periodicity at all. 20 seeds per class.
function discrimination() {
  const classes = {
    "sine P=10min amp=12": (seed) => noisySine(600, 12, 1.5, seed),
    "random walk": (seed) => {
      const rand = L.rng(seed);
      let v = 240, last = 0;
      return (s) => { while (last < s) { v += L.gauss(rand) * 0.9; last += 30; } return v; };
    },
    "red noise (AR1)": (seed) => {
      const rand = L.rng(seed);
      let x = 0, last = 0;
      return (s) => { while (last < s) { x = 0.97 * x + L.gauss(rand) * 1.6; last += 30; } return 240 + x; };
    },
  };
  const rows = [];
  for (const [name, make] of Object.entries(classes)) {
    const certainties = [];
    let n = 0, over5 = 0, over7 = 0, oscRegime = 0;
    for (let seed = 1; seed <= 20; seed++) {
      for (const e of feed(make(seed * 37), { cadenceS: 30, durationS: 6 * 3600, settings: {} })) {
        n++;
        certainties.push(e.m.certainty);
        if (e.m.cyclePeriod > 0 && e.m.certainty > 0.5) over5++;
        if (e.m.cyclePeriod > 0 && e.m.certainty > 0.7) over7++;
        if (e.m.regime === "oscillating" || e.m.regime === "mixed") oscRegime++;
      }
    }
    rows.push({
      signal: name, n,
      certaintyMedian: L.pct(certainties, 0.5),
      certaintyP90: L.pct(certainties, 0.9),
      shareOver05: over5 / n,
      shareOver07: over7 / n,
      shareOscillatingRegime: oscRegime / n,
    });
  }
  return rows;
}

console.log(JSON.stringify({
  periodCeiling: periodCeiling(),
  cadenceSweep: cadenceSweep(),
  discrimination: discrimination(),
}, null, 2));
