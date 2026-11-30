// Replay benchmark: run the analyzer over real ViVa station wind-direction
// series exactly as the plugin sees them on the boat, and score its cycle,
// prediction, lift and gradient-alarm output against a non-causal reference
// built independently of the plugin.

const fs = require("fs");
const path = require("path");
// ANALYZER=bench/baseline/windshiftAnalysis.v0.4.1.js runs the same benchmark
// against the pre-fix build, so every number here is a before/after pair.
const createAnalyzer = require(
  process.env.ANALYZER
    ? require("path").resolve(process.env.ANALYZER)
    : "../windshiftAnalysis.js"
);
const L = require("./lib.js");

// The live configuration on KarukeraPi (plugin-config-data/windshift.json).
const STATION_SETTINGS = {
  buffer_timeout_s: 10,
  timeseries_timeout_s: 20 * 60,
  dynamic_window: true,
  auto_calibrate: false,
  shift_threshold_rad: 4 * L.D2R,
};

const SHIFT_PROMINENCE_DEG = 4; // same threshold the plugin confirms on

function readCsv(file) {
  const rows = fs.readFileSync(file, "utf8").replace(/\r/g, "").trim().split("\n").slice(1);
  const out = [];
  for (const line of rows) {
    const m = line.match(/^"([^"]+)",(.+)$/);
    if (!m) continue;
    const t = Date.parse(m[1]);
    const v = parseFloat(m[2]);
    if (Number.isFinite(t) && Number.isFinite(v)) out.push({ t, v });
  }
  return out;
}

// Reference series: 1-minute circular means of the raw feed, unwrapped to
// degrees and lightly smoothed. Non-causal, so it can be used as truth.
function referenceSeries(dir) {
  const bins = new Map();
  for (const p of dir) {
    const k = Math.floor(p.t / 60000);
    if (!bins.has(k)) bins.set(k, []);
    bins.get(k).push(p.v);
  }
  const times = [], vals = [];
  for (const k of [...bins.keys()].sort((a, b) => a - b)) {
    const a = bins.get(k);
    const east = a.reduce((s, v) => s + Math.sin(v), 0) / a.length;
    const north = a.reduce((s, v) => s + Math.cos(v), 0) / a.length;
    times.push(k * 60000 + 30000);
    vals.push(Math.atan2(east, north));
  }
  const deg = L.smooth(L.unwrapDeg(vals), 1);
  return { times, deg };
}

function interp(times, deg, t) {
  if (t <= times[0]) return deg[0];
  if (t >= times[times.length - 1]) return deg[deg.length - 1];
  let lo = 0, hi = times.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid; else hi = mid;
  }
  const f = (t - times[lo]) / (times[hi] - times[lo]);
  return deg[lo] + f * (deg[hi] - deg[lo]);
}

function windowMean(times, deg, a, b) {
  const vals = [];
  for (let i = 0; i < times.length; i++) if (times[i] >= a && times[i] <= b) vals.push(deg[i]);
  return vals.length ? L.mean(vals) : null;
}

function runStation(slug, dataDir) {
  const dirFile = path.join(dataDir, `${slug}.dir.csv`);
  const spdFile = path.join(dataDir, `${slug}.spd.csv`);
  if (!fs.existsSync(dirFile)) return null;
  const dir = readCsv(dirFile);
  const spd = fs.existsSync(spdFile) ? readCsv(spdFile) : [];
  if (dir.length < 100) return null;

  const ref = referenceSeries(dir);
  const refExt = L.referenceExtremes(ref.times, ref.deg, SHIFT_PROMINENCE_DEG);

  // Reference cycle, in sliding 3 h windows: a Lomb-Scargle periodogram over
  // 4-45 min candidate periods, called credible at SNR >= 6.
  const refCycle = [];
  const WIN = 3 * 3600 * 1000;
  for (let t = ref.times[0] + WIN; t <= ref.times[ref.times.length - 1]; t += 10 * 60 * 1000) {
    const idx = [];
    for (let i = 0; i < ref.times.length; i++) if (ref.times[i] > t - WIN && ref.times[i] <= t) idx.push(i);
    if (idx.length < 60) continue;
    const d = L.dominantPeriod(idx.map((i) => ref.times[i]), idx.map((i) => ref.deg[i]), 240, 2700);
    if (d) refCycle.push({ t, ...d });
  }

  // --- replay -----------------------------------------------------------
  const analyzer = createAnalyzer();
  analyzer.config(STATION_SETTINGS);
  const emitted = [];
  // Every extreme the plugin ever confirms, counted by id so the capped
  // peaks/troughs lists can be compared with the reference count.
  const confirmed = new Set();
  let si = 0;
  for (const p of dir) {
    while (si < spd.length && spd[si].t <= p.t) {
      analyzer.appendWindSpeed(spd[si].v, new Date(spd[si].t).toISOString());
      si++;
    }
    analyzer.appendWindDirection(p.v, new Date(p.t).toISOString(), (m) => {
      emitted.push({ t: p.t, m });
      const sh = analyzer.shifts();
      for (const x of sh.peaks) confirmed.add("p" + x.time);
      for (const x of sh.troughs) confirmed.add("t" + x.time);
    });
  }

  // --- scoring ----------------------------------------------------------
  const claimed = emitted.filter((e) => e.m.certainty > 0.5 && e.m.cyclePeriod > 0);

  // Period agreement against the periodogram, where the periodogram itself
  // found a credible cycle.
  const periodDiffs = [];
  for (const e of claimed) {
    const r = refCycle.reduce((best, c) =>
      !best || Math.abs(c.t - e.t) < Math.abs(best.t - e.t) ? c : best, null);
    if (!r || Math.abs(r.t - e.t) > 15 * 60 * 1000 || r.snr < 6) continue;
    periodDiffs.push(Math.abs(e.m.cyclePeriod - r.period) / r.period);
  }

  // Prediction skill against the next reference extreme, with a naive
  // baseline for comparison: "the next extreme comes one median reference
  // half-interval from now".
  const refIntervals = [];
  for (let i = 1; i < refExt.length; i++) refIntervals.push((refExt[i].t - refExt[i - 1].t) / 1000);
  const baselineHalf = refIntervals.length ? L.pct(refIntervals, 0.5) : null;

  const predErrs = [], baseErrs = [];
  const nearestExtreme = (target) => {
    let best = null;
    for (const x of refExt) {
      if (best === null || Math.abs(x.t - target) < Math.abs(best - target)) best = x.t;
    }
    return best;
  };
  for (const e of claimed) {
    if (!(e.m.timeToNextShift > 0)) continue;
    const predicted = e.t + e.m.timeToNextShift * 1000;
    const near = nearestExtreme(predicted);
    if (near === null) continue;
    predErrs.push((predicted - near) / 1000);
    if (baselineHalf != null) {
      const basePredicted = e.t + baselineHalf * 1000;
      const baseNear = nearestExtreme(basePredicted);
      if (baseNear !== null) baseErrs.push((basePredicted - baseNear) / 1000);
    }
  }

  // Lifted tack against the non-causal truth: reference TWD minus a centred
  // one-hour mean of the reference series.
  let liftN = 0, liftRight = 0;
  for (const e of emitted) {
    if (e.m.liftedTack === 0) continue;
    const now = interp(ref.times, ref.deg, e.t);
    const m1h = windowMean(ref.times, ref.deg, e.t - 30 * 60 * 1000, e.t + 30 * 60 * 1000);
    if (m1h == null) continue;
    const trueOffset = now - m1h;
    if (Math.abs(trueOffset) < 3) continue;
    liftN++;
    if (Math.sign(e.m.liftedTack) === Math.sign(trueOffset)) liftRight++;
  }

  // Rapid gradient alarms: group consecutive flagged samples into episodes,
  // then ask whether the wind actually stayed shifted half an hour later.
  const episodes = [];
  let cur = null;
  for (const e of emitted) {
    if (e.m.gradientDetected) {
      if (!cur) cur = { start: e.t, end: e.t, peakDeg: e.m.rapidShiftDeg, speedCorrelated: e.m.speedCorrelated };
      else {
        cur.end = e.t;
        if (Math.abs(e.m.rapidShiftDeg) > Math.abs(cur.peakDeg)) cur.peakDeg = e.m.rapidShiftDeg;
        cur.speedCorrelated = cur.speedCorrelated || e.m.speedCorrelated;
      }
    } else if (cur) { episodes.push(cur); cur = null; }
  }
  if (cur) episodes.push(cur);

  for (const ep of episodes) {
    const before = windowMean(ref.times, ref.deg, ep.start - 25 * 60 * 1000, ep.start - 5 * 60 * 1000);
    const after = windowMean(ref.times, ref.deg, ep.start + 20 * 60 * 1000, ep.start + 40 * 60 * 1000);
    if (before == null || after == null) { ep.verdict = "unscorable"; continue; }
    const net = after - before;
    ep.netDeg = net;
    ep.verdict =
      Math.sign(net) === Math.sign(ep.peakDeg) && Math.abs(net) >= 0.5 * Math.abs(ep.peakDeg)
        ? "persisted"
        : "reverted";
  }

  const regimeCounts = {};
  for (const e of emitted) regimeCounts[e.m.regime] = (regimeCounts[e.m.regime] || 0) + 1;

  const credibleRef = refCycle.filter((c) => c.snr >= 6);

  return {
    slug,
    rawSamples: dir.length,
    medianSampleIntervalS: L.pct(dir.slice(1).map((p, i) => (p.t - dir[i].t) / 1000), 0.5),
    emissions: emitted.length,
    hours: (dir[dir.length - 1].t - dir[0].t) / 3600000,
    refExtremes: refExt.length,
    pluginExtremes: confirmed.size,
    extremeOverCount: refExt.length ? confirmed.size / refExt.length : null,
    refMedianIntervalS: baselineHalf,
    refCredibleCycleShare: refCycle.length ? credibleRef.length / refCycle.length : null,
    refMedianCyclePeriodS: credibleRef.length ? L.pct(credibleRef.map((c) => c.period), 0.5) : null,
    claimShare: emitted.length ? claimed.length / emitted.length : 0,
    claimedPeriodMedianS: claimed.length ? L.pct(claimed.map((e) => e.m.cyclePeriod), 0.5) : null,
    periodAgreementMedian: periodDiffs.length ? L.pct(periodDiffs, 0.5) : null,
    periodAgreementN: periodDiffs.length,
    predN: predErrs.length,
    predBiasS: predErrs.length ? L.mean(predErrs) : null,
    predMAES: predErrs.length ? L.mean(predErrs.map(Math.abs)) : null,
    baselineMAES: baseErrs.length ? L.mean(baseErrs.map(Math.abs)) : null,
    liftAccuracy: liftN ? liftRight / liftN : null,
    liftN,
    gradientEpisodes: episodes.length,
    gradientPersisted: episodes.filter((e) => e.verdict === "persisted").length,
    gradientReverted: episodes.filter((e) => e.verdict === "reverted").length,
    gradientSpeedCorrelated: episodes.filter((e) => e.speedCorrelated).length,
    regimeShare: Object.fromEntries(
      Object.entries(regimeCounts).map(([k, v]) => [k, v / emitted.length])
    ),
    amplitudeMedianDeg: claimed.length ? L.pct(claimed.map((e) => e.m.oscillationAmplitudeDeg), 0.5) : null,
    deltaMedianDeg: emitted.length ? L.pct(emitted.map((e) => e.m.delta * L.R2D), 0.5) : null,
  };
}

const dataDir = process.argv[2];
const slugs = process.argv.slice(3);
const results = slugs.map((s) => runStation(s, dataDir)).filter(Boolean);
console.log(JSON.stringify(results, null, 2));
