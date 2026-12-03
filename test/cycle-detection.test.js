const assert = require('chai').assert;
const createAnalyzer = require('../windshiftAnalysis.js');

const D2R = Math.PI / 180;
const T0 = Date.parse('2026-11-30T00:00:00Z');

const STATION = {
  buffer_timeout_s: 10,
  timeseries_timeout_s: 20 * 60,
  dynamic_window: true,
  auto_calibrate: false,
  shift_threshold_rad: 4 * D2R,
};

function norm2pi(a) {
  return ((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
}

// Deterministic noise so these tests never flake.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
function gauss(rand) {
  return Math.sqrt(-2 * Math.log(Math.max(rand(), 1e-12))) * Math.cos(2 * Math.PI * rand());
}

// Feed a signal in degrees at a station-like 30 s cadence and collect metrics.
function drive(signalDeg, durationS, { cadenceS = 30, speed = null, noiseDeg = 1, seed = 7 } = {}) {
  const analyzer = createAnalyzer();
  analyzer.config(STATION);
  const rand = rng(seed);
  const out = [];
  for (let s = 0; s <= durationS; s += cadenceS) {
    const iso = new Date(T0 + s * 1000).toISOString();
    if (speed) analyzer.appendWindSpeed(speed(s), iso);
    analyzer.appendWindDirection(
      norm2pi((signalDeg(s) + gauss(rand) * noiseDeg) * D2R),
      iso,
      (m) => out.push({ s, m })
    );
  }
  return out;
}

const sine = (periodS, ampDeg, base = 240) => (s) =>
  base + ampDeg * Math.sin((2 * Math.PI * s) / periodS);

describe('cyclic shift detection', () => {
  it('locks onto a 10 minute oscillation and gets the period right', () => {
    const out = drive(sine(600, 12), 6 * 3600);
    const locked = out.filter((e) => e.m.cyclePeriod > 0 && e.m.certainty > 0.7);
    assert.isAbove(locked.length / out.length, 0.8, 'should be locked most of the run');
    const last = locked[locked.length - 1].m;
    assert.closeTo(last.cyclePeriod, 600, 60);
  });

  it('refuses a 50 minute swing, just the other side of the ceiling', () => {
    // The companion to the 40 minute case below: together they pin the
    // ceiling from both sides. The accidental ceiling this replaced sat at
    // whatever the min/max envelope window happened to be; this one is a
    // judgement about what a tactician can use, so it is worth pinning.
    const out = drive(sine(3000, 14), 12 * 3000);
    const claimed = out.filter((e) => e.m.cyclePeriod > 0 && e.m.certainty > 0.7);
    assert.isEmpty(claimed, '50 min is past the ceiling');
  });

  it('does not report a slow oscillation as a gradient shift', () => {
    const out = drive(sine(3000, 14), 12 * 3000);
    const flagged = out.filter((e) => e.m.gradientDetected).length;
    assert.isBelow(flagged / out.length, 0.15, 'an oscillation is not a front');
  });

  it('still raises the gradient alarm on a real front', () => {
    const atS = 2 * 3600;
    const front = (s) => (s <= atS ? 240 : 240 + 25 * Math.min(1, (s - atS) / 600));
    const out = drive(front, 4 * 3600, { speed: (s) => (s <= atS ? 6 : 9) });
    const before = out.filter((e) => e.s < atS);
    const after = out.filter((e) => e.s >= atS);
    assert.isEmpty(before.filter((e) => e.m.gradientDetected), 'no alarm in steady wind');
    assert.isNotEmpty(after.filter((e) => e.m.gradientDetected), 'alarm on the front');
  });

  it('keeps the countdown ticking instead of parking it at zero', () => {
    const out = drive(sine(600, 12), 6 * 3600);
    const locked = out.filter((e) => e.m.cyclePeriod > 0 && e.m.certainty > 0.7);
    const live = locked.filter((e) => e.m.timeToNextShift > 0);
    assert.isAbove(live.length / locked.length, 0.9);
    for (const e of live) assert.isAtMost(e.m.timeToNextShift, e.m.cyclePeriod / 2 + 1);
  });

  it('forgets a cycle once the wind stops producing extremes', () => {
    const analyzer = createAnalyzer();
    analyzer.config(STATION);
    let last = null;
    const osc = sine(600, 12);
    for (let s = 0; s <= 4 * 3600; s += 30) {
      // Oscillate for two hours, then hold a steady direction.
      const v = s < 2 * 3600 ? osc(s) : 240;
      analyzer.appendWindDirection(
        norm2pi(v * D2R),
        new Date(T0 + s * 1000).toISOString(),
        (m) => (last = m)
      );
    }
    assert.equal(last.cyclePeriod, 0, 'a stopped oscillation must expire');
    assert.equal(last.certainty, 0);
  });

  it('names the lifted tack from the offset to the mean, with no cycle needed', () => {
    // Two incommensurate swings: the wind wanders well away from its own mean
    // but never settles into a period the detector can lock, which is what a
    // real gradient day looks like. The lifted tack is still a fact.
    const wander = (s) =>
      240 + 11 * Math.sin((2 * Math.PI * s) / 740) + 8 * Math.sin((2 * Math.PI * s) / 1870);
    const out = drive(wander, 6 * 3600);
    const displaced = out.filter((e) => Math.abs(e.m.oscillationOffsetDeg) > 2);
    assert.isNotEmpty(displaced, 'a wandering wind is still displaced from its mean');
    for (const e of displaced) {
      assert.equal(
        e.m.liftedTack,
        Math.sign(e.m.oscillationOffsetDeg),
        'veer lifts starboard, back lifts port'
      );
    }
    const unlocked = displaced.filter((e) => e.m.certainty <= 0.7);
    assert.isNotEmpty(unlocked, 'and it is published without a locked cycle');
  });

  it('refuses a cycle slower than the tactical ceiling', () => {
    // 90 min is a gradient rotation, not something to tack on. Before the
    // ceiling this locked and was published as an oscillation, and the
    // countdown it produced was worse than guessing a constant interval.
    const out = drive(sine(5400, 14), 12 * 3600);
    const claimed = out.filter((e) => e.m.cyclePeriod > 0 && e.m.certainty > 0.7);
    assert.isEmpty(claimed, 'a 90 minute swing must not be called an oscillation');
    const over = out.filter((e) => e.m.cyclePeriod > 45 * 60);
    assert.isEmpty(over, 'no period above the ceiling may ever be published');
  });

  it('still locks the slowest oscillation that is worth tacking on', () => {
    const out = drive(sine(2400, 14), 12 * 3600);
    const locked = out.filter((e) => e.m.cyclePeriod > 0 && e.m.certainty > 0.7);
    assert.isAbove(locked.length / out.length, 0.6, '40 min is inside the ceiling');
    assert.closeTo(locked[locked.length - 1].m.cyclePeriod, 2400, 240);
  });

  it('needs three intervals, not two wiggles, before believing a period', () => {
    // Two same-type intervals are two wiggles, which meandering wind makes
    // without oscillating. The third must agree, so the earliest a 10 min
    // cycle can lock is two full periods in rather than one and a half.
    const out = drive(sine(600, 12), 6 * 3600);
    const first = out.find((e) => e.m.cyclePeriod > 0 && e.m.certainty > 0.7);
    assert.isDefined(first, 'it must still lock eventually');
    assert.isAtLeast(first.s, 1200, 'three intervals span two full periods');
  });

  it('catches a front on wind that was meandering slowly beforehand', () => {
    // detectRapidShift widens its recent window to three quarters of a
    // locked cycle, and the adaptive threshold rises with the station's own
    // swing, so wind that was already wandering 20 degrees is the case where
    // a real front is most likely to be talked out of. It must not be.
    const meanderThenFront = (s) => {
      const base = 240 + 10 * Math.sin((2 * Math.PI * s) / 6000);
      const frontAt = 3 * 3600;
      if (s < frontAt) return base;
      return base + 25 * Math.min(1, (s - frontAt) / 600);
    };
    const out = drive(meanderThenFront, 4 * 3600);
    const alarmed = out.filter((e) => e.s > 3 * 3600 && e.m.gradientDetected);
    assert.isNotEmpty(alarmed, 'a 25 degree front in 10 minutes must raise the alarm');
  });

  it('raises the rapid-shift threshold above a station\'s own swing', () => {
    const out = drive(sine(3000, 20), 12 * 3000);
    const settled = out[out.length - 1].m;
    assert.isAbove(settled.rapidShiftThresholdDeg, 10, 'adaptive, not the bare floor');
  });
});
