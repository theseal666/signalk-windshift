// Synthetic benchmark: feed the analyzer wind series whose true oscillation
// period, amplitude, mean and phase are known exactly, and score what it
// reports against that truth.

// ANALYZER=bench/baseline/windshiftAnalysis.v0.4.1.js runs the same benchmark
// against the pre-fix build, so every number here is a before/after pair.
const createAnalyzer = require(
  process.env.ANALYZER
    ? require("path").resolve(process.env.ANALYZER)
    : "../windshiftAnalysis.js"
);
const L = require("./lib.js");

const STATION_SETTINGS = {
  buffer_timeout_s: 10,
  timeseries_timeout_s: 1200,
  dynamic_window: true,
  auto_calibrate: false,
  shift_threshold_rad: 4 * L.D2R,
};

// --- signal models ------------------------------------------------------
// Every model returns the true TWD in degrees at time `s` seconds, plus the
// true oscillation mean at that moment, so offset/lift can be scored.

function sine({ base = 240, amp = 12, period = 600, drift = 0 }) {
  return (s) => ({
    twd: base + drift * (s / 3600) + amp * Math.sin((2 * Math.PI * s) / period),
    mean: base + drift * (s / 3600),
  });
}

// Real oscillating shifts dwell near the extremes and swing through quickly:
// a soft trapezoid is a better stand-in than a pure sine.
function trapezoid({ base = 240, amp = 12, period = 600, drift = 0 }) {
  return (s) => {
    const ph = ((s % period) + period) % period / period;
    const tri = ph < 0.5 ? 4 * ph - 1 : 3 - 4 * ph;
    const shaped = Math.tanh(2.2 * tri) / Math.tanh(2.2);
    return {
      twd: base + drift * (s / 3600) + amp * shaped,
      mean: base + drift * (s / 3600),
    };
  };
}

// A front: steady wind, then a ramp of `stepDeg` over `overS`, with the wind
// speed lifting through the ramp the way a real frontal passage does.
function front({ base = 240, stepDeg = 25, overS = 600, atS = 2 * 3600 }) {
  const f = (s) => {
    if (s <= atS) return { twd: base, mean: base };
    const f2 = Math.min(1, (s - atS) / overS);
    return { twd: base + stepDeg * f2, mean: base + stepDeg * f2 };
  };
  f.speed = (s) => {
    if (s <= atS) return 6;
    return 6 + 3 * Math.min(1, (s - atS) / overS);
  };
  return f;
}

function pureDrift({ base = 240, drift = 20 }) {
  return (s) => ({ twd: base + drift * (s / 3600), mean: base + drift * (s / 3600) });
}

function randomWalk({ base = 240, stepDeg = 0.8, seed = 7 }) {
  const rand = L.rng(seed);
  let v = base;
  let last = 0;
  return (s) => {
    while (last < s) { v += L.gauss(rand) * stepDeg; last += 30; }
    return { twd: v, mean: v };
  };
}

// Period doubles halfway through — tests how fast the estimate follows.
function periodChange({ base = 240, amp = 12, p1 = 480, p2 = 960, at = 7200 }) {
  return (s) => {
    let ph;
    if (s < at) ph = (2 * Math.PI * s) / p1;
    else ph = (2 * Math.PI * at) / p1 + (2 * Math.PI * (s - at)) / p2;
    return { twd: base + amp * Math.sin(ph), mean: base };
  };
}

// --- truth extraction ---------------------------------------------------

function trueExtremes(model, durationS, stepS) {
  const times = [], vals = [];
  for (let s = 0; s <= durationS; s += stepS) { times.push(s); vals.push(model(s).twd); }
  const ext = [];
  for (let i = 1; i < vals.length - 1; i++) {
    if ((vals[i] >= vals[i - 1] && vals[i] > vals[i + 1]) ||
        (vals[i] <= vals[i - 1] && vals[i] < vals[i + 1])) {
      ext.push({ s: times[i], v: vals[i] });
    }
  }
  // Collapse flat tops into a single extreme at their centre.
  const merged = [];
  for (const e of ext) {
    const prev = merged[merged.length - 1];
    if (prev && e.s - prev.s < stepS * 4 && Math.abs(e.v - prev.v) < 0.05) {
      prev.s = (prev.s + e.s) / 2;
    } else merged.push({ ...e });
  }
  return merged;
}

// --- run one scenario ---------------------------------------------------

function run(scenario) {
  const { model, durationS, cadenceS, noiseDeg = 0.5, seed = 42, truePeriod } = scenario;
  const rand = L.rng(seed);
  const analyzer = createAnalyzer();
  analyzer.config(STATION_SETTINGS);

  const t0 = Date.parse("2026-11-30T00:00:00Z");
  const samples = [];
  const emitted = [];

  for (let s = 0; s <= durationS; s += cadenceS) {
    const truth = model(s);
    const noisy = truth.twd + L.gauss(rand) * noiseDeg;
    samples.push({ s, truth: truth.twd, mean: truth.mean, noisy });
    if (model.speed) {
      analyzer.appendWindSpeed(model.speed(s), new Date(t0 + s * 1000).toISOString());
    }
    analyzer.appendWindDirection(
      L.normalize2pi(noisy * L.D2R),
      new Date(t0 + s * 1000).toISOString(),
      (m) => emitted.push({ s, m })
    );
  }

  const ext = trueExtremes(model, durationS, cadenceS);

  // Period accuracy over the final third of the run, once the detector has
  // had time to see several cycles.
  const tail = emitted.filter((e) => e.s > durationS * 0.66);
  const periodErrs = [], certainties = [], ampErrs = [];
  for (const e of tail) {
    certainties.push(e.m.certainty);
    if (truePeriod && e.m.cyclePeriod > 0) {
      periodErrs.push(Math.abs(e.m.cyclePeriod - truePeriod) / truePeriod);
    }
    if (scenario.trueAmp && e.m.oscillationAmplitudeDeg > 0) {
      ampErrs.push(Math.abs(e.m.oscillationAmplitudeDeg - scenario.trueAmp) / scenario.trueAmp);
    }
  }

  // Detection latency: first emission with a credible cycle, expressed in
  // true cycles elapsed.
  const firstGood = emitted.find((e) => e.m.cyclePeriod > 0 && e.m.certainty > 0.5);
  const latencyCycles = firstGood && truePeriod ? firstGood.s / truePeriod : null;

  // Prediction skill: where the countdown says the next extreme lands,
  // against the nearest true extreme. Scoring against the *next* true extreme
  // instead looks like a large error during the lag between a real extreme and
  // its confirmation, when the detector is still counting down to one that has
  // already happened, and that lag is a property of the threshold rather than
  // of the prediction.
  const predErrs = [];
  for (const e of emitted) {
    if (!(e.m.timeToNextShift > 0) || e.m.certainty <= 0.5) continue;
    const predicted = e.s + e.m.timeToNextShift;
    let nearest = null;
    for (const x of ext) {
      if (nearest === null || Math.abs(x.s - predicted) < Math.abs(nearest - predicted)) {
        nearest = x.s;
      }
    }
    if (nearest === null) continue;
    predErrs.push(predicted - nearest);
  }

  // Lifted-tack accuracy, scored only where the true displacement from the
  // true mean is clearly outside the plugin's own 2 deg deadband.
  let liftTotal = 0, liftRight = 0;
  for (const e of emitted) {
    const sample = samples.find((x) => x.s === e.s);
    if (!sample) continue;
    const trueOffset = sample.truth - sample.mean;
    if (Math.abs(trueOffset) < 3) continue;
    if (e.m.liftedTack === 0) continue;
    liftTotal++;
    if (Math.sign(e.m.liftedTack) === Math.sign(trueOffset)) liftRight++;
  }

  const regimeCounts = {};
  for (const e of emitted) regimeCounts[e.m.regime] = (regimeCounts[e.m.regime] || 0) + 1;

  const gradientFlagged = emitted.filter((e) => e.m.gradientDetected).length;

  // Front scenarios: how long until the alarm fires, and whether it cried
  // wolf during the steady hours before the front arrived.
  let alarmLatencyS = null, falseAlarmShareBefore = null, speedCorrelatedAfter = null;
  if (scenario.frontAtS != null) {
    const before = emitted.filter((e) => e.s < scenario.frontAtS);
    const after = emitted.filter((e) => e.s >= scenario.frontAtS);
    const hit = after.find((e) => e.m.gradientDetected);
    alarmLatencyS = hit ? hit.s - scenario.frontAtS : null;
    falseAlarmShareBefore = before.length
      ? before.filter((e) => e.m.gradientDetected).length / before.length
      : null;
    speedCorrelatedAfter = after.length
      ? after.filter((e) => e.m.speedCorrelated).length / after.length
      : null;
  }

  return {
    alarmLatencyS,
    falseAlarmShareBefore,
    speedCorrelatedAfter,
    name: scenario.name,
    emissions: emitted.length,
    trueExtremes: ext.length,
    latencyCycles,
    certaintyMedian: L.pct(certainties, 0.5),
    periodErrMedian: periodErrs.length ? L.pct(periodErrs, 0.5) : null,
    periodErrP90: periodErrs.length ? L.pct(periodErrs, 0.9) : null,
    ampErrMedian: ampErrs.length ? L.pct(ampErrs, 0.5) : null,
    predBias: predErrs.length ? L.mean(predErrs) : null,
    predMAE: predErrs.length ? L.mean(predErrs.map(Math.abs)) : null,
    predWithinQuarter: predErrs.length && truePeriod
      ? predErrs.filter((x) => Math.abs(x) <= truePeriod / 4).length / predErrs.length
      : null,
    predN: predErrs.length,
    liftAccuracy: liftTotal ? liftRight / liftTotal : null,
    liftN: liftTotal,
    regimeShare: Object.fromEntries(
      Object.entries(regimeCounts).map(([k, v]) => [k, v / emitted.length])
    ),
    gradientFlaggedShare: emitted.length ? gradientFlagged / emitted.length : 0,
  };
}

// --- scenario table -----------------------------------------------------

const H = 3600;
const scenarios = [];

// Clean sines across the period range a dinghy/keelboat tactician cares about,
// at both the 33 s cadence of a ViVa station and the 1 s cadence of masthead
// instruments.
for (const cad of [1, 33]) {
  for (const p of [300, 600, 1200, 2400]) {
    scenarios.push({
      name: `sine P=${p / 60}min amp=12 noise=0.5 cadence=${cad}s`,
      model: sine({ amp: 12, period: p }), truePeriod: p, trueAmp: 12,
      durationS: Math.max(6 * H, 10 * p), cadenceS: cad, noiseDeg: 0.5,
    });
  }
}

// Amplitude sweep: a 5 deg swing is below twice the 4 deg confirm threshold.
for (const a of [4, 6, 10, 20]) {
  scenarios.push({
    name: `sine P=10min amp=${a} noise=0.5 cadence=33s`,
    model: sine({ amp: a, period: 600 }), truePeriod: 600, trueAmp: a,
    durationS: 6 * H, cadenceS: 33, noiseDeg: 0.5,
  });
}

// Noise sweep at a realistic 10 min / 12 deg oscillation.
for (const n of [1, 2, 4]) {
  scenarios.push({
    name: `sine P=10min amp=12 noise=${n} cadence=33s`,
    model: sine({ amp: 12, period: 600 }), truePeriod: 600, trueAmp: 12,
    durationS: 6 * H, cadenceS: 33, noiseDeg: n,
  });
}

// Realistic waveform instead of a sine.
scenarios.push({
  name: "trapezoid P=10min amp=12 noise=1 cadence=33s",
  model: trapezoid({ amp: 12, period: 600 }), truePeriod: 600, trueAmp: 12,
  durationS: 6 * H, cadenceS: 33, noiseDeg: 1,
});

// Oscillation riding on a gradient.
for (const d of [5, 15]) {
  scenarios.push({
    name: `sine P=10min amp=12 + drift ${d}deg/h cadence=33s`,
    model: sine({ amp: 12, period: 600, drift: d }), truePeriod: 600, trueAmp: 12,
    durationS: 6 * H, cadenceS: 33, noiseDeg: 1,
  });
}

// Slow oscillations: the band the pre-fix build could not reach, and reported
// as a gradient shift instead.
for (const p of [2400, 3000, 3600]) {
  scenarios.push({
    name: `slow sine P=${p / 60}min amp=14 cadence=33s`,
    model: sine({ amp: 14, period: p }), truePeriod: p, trueAmp: 14,
    durationS: 12 * p, cadenceS: 33, noiseDeg: 1,
  });
}

// A genuine front must still be caught, and caught quickly. This is the
// control on the adaptive alarm threshold.
scenarios.push({
  name: "FRONT 25deg over 10min after 2h steady",
  model: front({ stepDeg: 25, overS: 600, atS: 2 * 3600 }),
  durationS: 4 * H, cadenceS: 33, noiseDeg: 1, frontAtS: 2 * 3600,
});
scenarios.push({
  name: "FRONT 15deg over 20min after 2h steady",
  model: front({ stepDeg: 15, overS: 1200, atS: 2 * 3600 }),
  durationS: 4 * H, cadenceS: 33, noiseDeg: 1, frontAtS: 2 * 3600,
});

// Negative controls: nothing cyclic is present, so a confident cycle or an
// "oscillating" regime here is a false positive.
scenarios.push({
  name: "NEGATIVE pure drift 20deg/h cadence=33s",
  model: pureDrift({ drift: 20 }), durationS: 6 * H, cadenceS: 33, noiseDeg: 1,
});
scenarios.push({
  name: "NEGATIVE random walk cadence=33s",
  model: randomWalk({ stepDeg: 0.8 }), durationS: 6 * H, cadenceS: 33, noiseDeg: 1,
});

// Non-stationary period.
scenarios.push({
  name: "period change 8min -> 16min at t=2h",
  model: periodChange({}), truePeriod: 960, trueAmp: 12,
  durationS: 6 * H, cadenceS: 33, noiseDeg: 1,
});

const results = scenarios.map(run);
console.log(JSON.stringify(results, null, 2));
