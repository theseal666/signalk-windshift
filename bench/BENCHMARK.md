# Benchmark: cyclic wind-shift detection

Builds compared: v0.4.1, the build that was running on KarukeraPi before any
of this work, then v0.5.0, then v0.5.1. All three are driven through the same
harness, so every number below is a before/after pair.
`ANALYZER=bench/baseline/windshiftAnalysis.v0.4.1.js` or
`.../windshiftAnalysis.v0.5.0.js` selects an earlier build.

Sections up to and including the replay of 2026-11-30 compare v0.4.1 with
v0.5.0. The two sections at the end, on the cycle ceiling, compare v0.5.0
with v0.5.1 and were written after three nights of unattended checks turned
up a failure the first round could not see.

Configuration under test: the live one from KarukeraPi, `twd_buffer_time` 10 s,
`min_max_calc_time` 20 min, `shift_threshold_deg` 4, `dynamic_window` on,
`auto_calibrate` off.

Real data: 26 h of ViVa station wind from the QuestDB instance on the Pi,
2026-11-29 21:10 to 2026-11-30 23:10, five stations at 30 s raw cadence. The
ceiling sections below add 2026-12-01 and 2026-12-02, collected the same way
by the nightly check in `../../windshift-daily`.

Two benchmarks run. The synthetic one feeds oscillations whose period,
amplitude, mean and phase are known exactly. The replay one feeds the real
station series through the same analyzer and scores it against a non-causal
reference (one-minute circular means, a 4° prominence extreme finder allowed to
look forward, and a Lomb-Scargle periodogram) that shares no code with the
plugin.

## What was wrong, and what changed

**The period ceiling was an accident of an unrelated setting.** `calculateCycle`
needs two same-type intervals and `pruneShiftHistory` discarded extremes older
than three times `timeseries_timeout_s`, the min/max envelope window. Two peaks
plus two troughs span one and a half periods, so with the live 20 min setting
nothing above about 35 min could ever be seen. Extremes are now kept for a
multiple of the detected cycle, with a floor wide enough to bootstrap an
hour-long one, and a cycle is dropped once no extreme has arrived for one and a
half periods, which is a far better staleness test than an arbitrary window.
Removing the accident left nothing at the top end at all, which turned out to
matter on real wind three days later; the ceiling that replaced it is in "The
cycle ceiling" below.

**The gradient alarm fired on the oscillations it was meant to be distinguished
from.** `detectRapidShift` compared a 5 min window against the preceding 20 min,
and widened the recent window to three quarters of a cycle only once
`certainty > 0.5`. That is circular: the slow cycles that most need the guard
are exactly the ones the ceiling above made unlockable. The 10° threshold is now
adaptive, raised to 1.3 times the 90th percentile of the source's own 5-versus-20
minute level changes over the preceding three hours. Steady wind keeps the 10°
floor; a station that swings 20° on its own has to do something bigger than that
before it counts as a front.

**The zigzag detector counted noise as shifts.** It ran straight on the 60 s
averaged series, confirming between 2.3 and 3.1 times as many extremes as the
smoothed reference found, which dragged the period estimate towards half the
truth. It now sees a running median of three samples, timestamped at the middle
sample so extreme timing stays exact, and the running extreme updates on a
strict comparison. Accepting a tie moved the recorded extreme a whole sample
past where the wind actually turned, which was worth tens of seconds of
prediction error at station cadence.

**The countdown parked at zero.** `timeToNextShift` clamped at zero once half a
cycle had passed since the last confirmed extreme, and confirming an extreme
always lags it. On a five minute cycle at station cadence the lag alone exceeded
half a period, so the number read zero for the entire run even though the period
was correct. It now rolls forward in half-cycle steps, bounded by the staleness
check.

**`certainty > 0.5` was not a gate.** Structureless wind cleared it a quarter of
the time. Everything that acts on a cycle now uses 0.7, which on synthetic runs
costs about one point of sensitivity.

**Lifted tack was gated on a cycle it does not need.** Which tack the wind lifts
is a fact about where it sits relative to its own de-oscillated mean. The cycle
only says how long that will last, and `regime` and `timeToNextShift` already
carry that. Ungating it took the output from 238 calls over 26 h of real data to
1675, at the same accuracy.

One recommendation from the first benchmark round was dropped. Flushing the
averaging buffer on a timer, so a 30 s feed yields 30 s output instead of 60 s,
would halve the averaging per output point and hand the detector a noisier
series. For a feed slower than `twd_buffer_time` the current pairing is useful
smoothing, not a bug, and the median filter is the better place to get
robustness. The 60 s effective resolution is documented rather than changed.

## Synthetic: period range

Lock share is the fraction of output carrying a cycle above the confidence gate.
False gradient is the fraction raising `gradientDetected` on a signal that is
purely oscillating. 30 s samples, 12° amplitude, 1° noise.

| True period | Lock share | False gradient | Period error after |
|---|---|---|---|
| 5 min | 97.2 % → 96.1 % | 0.0 % → 0.0 % | 2.5 % |
| 10 min | 94.7 % → 93.1 % | 1.1 % → 1.1 % | 0.0 % |
| 15 min | 92.2 % → 91.9 % | 1.9 % → 2.2 % | 0.8 % |
| 20 min | 89.4 % → 89.2 % | 2.8 % → 2.5 % | 0.6 % |
| 25 min | 86.9 % → 86.7 % | 5.8 % → 4.4 % | 0.5 % |
| 30 min | 84.4 % → 83.9 % | 8.3 % → 6.1 % | 0.5 % |
| 35 min | 84.3 % → 84.0 % | 8.3 % → 4.5 % | 0.6 % |
| **40 min** | **0 % → 84.2 %** | **66.9 % → 2.7 %** | 0.5 % |
| **50 min** | **0 % → 84.3 %** | **64.2 % → 2.3 %** | 0.5 % |
| **60 min** | **0 % → 84.0 %** | **60.1 % → 3.6 %** | 1.2 % |

The band from 40 to 60 minutes went from invisible, and actively misreported as a
gradient shift, to tracked with the period recovered to about 1 %. Nothing below
35 minutes was traded away for it; the small losses in lock share are the higher
confidence gate, and the false gradient rate improves there too.

v0.5.1 gives the 50 and 60 minute rows back deliberately: both return to a lock
share of zero, because a cycle that slow is no longer called an oscillation at
all. The reasoning and the cost are in "The cycle ceiling" below.

## Synthetic: prediction and timing

Prediction error is measured against the nearest true extreme. The first round of
this benchmark scored against the next true extreme after the sample, which
charges the detector a full half-cycle during the lag between a real extreme and
its confirmation, and that lag is a property of the confirm threshold rather than
of the prediction. The numbers below are therefore not comparable with the first
round's, and both builds are rescored under the fair convention.

| Signal (30 s samples) | Countdown available | Pred MAE | Hit within P/4 |
|---|---|---|---|
| P=5 min, amp 12 | 76 % → 96 % | 27.2 s → 25.7 s | 100 % → 100 % |
| P=10 min, amp 12, noise 1 | 68 % → 93 % | 26.6 s → 23.4 s | 100 % → 99 % |
| P=10 min, amp 4 | 46 % → 92 % | 27.5 s → 25.4 s | 100 % → 99 % |
| P=10 min, noise 4 | 64 % → 93 % | 41.1 s → 32.9 s | 100 % → 99 % |
| P=20 min, amp 12 | 68 % → 89 % | 36.0 s → 33.1 s | 99 % → 99 % |
| Trapezoid P=10 min | 65 % → 94 % | 35.2 s → 29.1 s | 99 % → 98 % |
| P=10 min + 15 °/h drift | 68 % → 93 % | 25.9 s → 22.8 s | 100 % → 99 % |
| P=40 min, amp 12 | 0 % → 81 % | — → 69.0 s | — → 97 % |
| P=50 min, amp 14 | 0 % → 84 % | — → 121.1 s | — → 97 % |
| P=60 min, amp 14 | 0 % → 84 % | — → 137.5 s | — → 97 % |
| Period 8 → 16 min at t=2 h | 65 % → 85 % | 37.6 s → 42.4 s | 100 % → 99 % |

Recorded extreme times, scored against the analytic extremes of a 10 min sine,
moved from a mean of +16 s with 25 s RMS to −7 s with 19 s RMS at station
cadence. The one case that got worse is the period change, where rolling the
countdown forward through a cycle that is itself changing accumulates error.

## Synthetic: a front must still be caught

The control on the adaptive threshold. 25° over 10 min after two steady hours,
with the wind speed lifting from 6 to 9 m/s through the ramp.

| | v0.4.1 | v0.5.0 |
|---|---|---|
| Alarm latency after the front starts | 423 s | 423 s |
| False alarms in the two steady hours before | none | none |

A gentler front, 15° over 20 min, raises no alarm in either build: a 5-versus-20
minute level change never reaches the threshold. That rotation shows up in
`gradientRate` and `meanDrift1h` instead, which is where a shift that slow
belongs.

## Synthetic: does certainty mean anything

Twenty six-hour runs per class, 30 s samples. "Oscillating regime" is the share
of output calling the wind oscillating or mixed, which is what the dashboard
shows.

| Signal | Over 0.5 | Over 0.7 | Oscillating regime |
|---|---|---|---|
| Sine, P=10 min, amp 12° | 94.7 % → 93.3 % | 94.7 % → 93.3 % | 94.7 % → 93.3 % |
| Random walk | 23.8 % → 15.9 % | 13.9 % → 8.8 % | 23.8 % → 8.8 % |
| Red noise, AR(1) | 24.4 % → 24.8 % | 5.8 % → 8.6 % | 24.4 % → 8.6 % |

Sensitivity is essentially unchanged and the share of structureless wind
presented as oscillating falls from about a quarter to under a tenth.

## Replay: 26 h of real station wind

Over-count is confirmed extremes divided by the reference's. Claim share is the
fraction of output carrying a cycle above the gate. Baseline MAE is a predictor
that always answers with the median reference interval, so a ratio above 1.0
means the plugin is worse than a constant guess.

| Station | Over-count | Claimed period | Reference peak | Claim share | Pred MAE | Baseline | Lift accuracy | Lift calls |
|---|---|---|---|---|---|---|---|---|
| vinga | 2.47 → 0.98 | 4.8 → 19.5 min | 36 min | 12.1 % → 8.2 % | 199 → 182 s | 226 s | 75 % → 80 % | 44 → 318 |
| hamneskar | 3.05 → 0.94 | 5.9 → 17.4 min | 34 min | 11.8 % → 18.3 % | 253 → 165 s | 185 s | 90 % → 88 % | 40 → 265 |
| skallen | 2.69 → 1.01 | 6.5 → 13.4 min | 41 min | 11.1 % → 5.8 % | 462 → 221 s | 235 s | 74 % → 87 % | 39 → 295 |
| mitholmarna | 2.34 → 0.95 | 3.9 → 10.9 min | 32 min | 18.4 % → 1.8 % | 137 → 112 s | 113 s | 78 % → 79 % | 85 → 409 |
| ringhals | 2.31 → 0.99 | 3.7 → 9.6 min | 32 min | 10.5 % → 6.4 % | 112 → 132 s | 138 s | 87 % → 78 % | 30 → 388 |

Across the five, the claimed period's disagreement with the periodogram fell
from 83-88 % to 20-49 %, the countdown went from 1.01 times the constant
baseline to 0.92, lifted tack went from 190 right out of 238 to 1368 out of 1675,
and the share of output calling this wind oscillating or mixed fell from 12.8 %
to 0.9 %. Gradient alarms went from 41 episodes with 25 still in force half an
hour later to 38 with 22, so the alarm did not become trigger-happy on real
data either. `speedCorrelated` still never fired in 26 h.

That last number is the honest headline. The wind on 2026-11-30 had no tactical
oscillation in it: detrended spread 8 to 10° per station, net rotation 10 to 21°
over the whole day, and a red spectrum with power rising steadily towards longer
periods and no isolated peak anywhere. The old build claimed a cycle an eighth
of the time on that wind. The new build claims one about a hundredth of the
time, which is the right answer.

What is still imperfect is that the periods it does claim, 10 to 20 minutes, sit
near half the spectral peak at 32 to 41 minutes. The over-count is gone, so this
is no longer noise being counted as shifts; it is the detector preferring the
shorter structure that genuinely exists in these series over the longer one that
carries more power. Whether that is wrong depends on which one a tactician would
sail on, and that question needs a day with a real oscillation to settle.

## The cycle ceiling: what three unattended nights found

The nightly check in `../../windshift-daily` replayed each day's five stations
without supervision. Three nights in, all three verdicts were gradient-day, so
the oscillating day is still owed. What the three days did show was a failure
v0.5.0's own benchmark could not: with the accidental period ceiling gone and
nothing in its place, the detector began claiming cycles far too slow to tack
on.

| Day | Station | Claimed cycle | Claim share | Countdown vs a constant guess |
|---|---|---|---|---|
| 2026-12-02 | skallen | 106.2 min | 19.8 % | 1.44 |
| 2026-12-02 | hamneskar | 46.6 min | 5.4 % | 1.31 |
| 2026-12-01 | skallen | 28.7 min | 7.1 % | 1.01 |
| 2026-12-01 | hamneskar | 27.0 min | 8.5 % | 1.26 |

2026-12-02 was a frontal day, 100 to 135° of net rotation at every station.
`calculateCycle` needs two same-type intervals, and two slow wiggles on a
meandering rotation satisfy that, so half a day's turning was published as a
106 minute oscillation for a fifth of the day. Across all fifteen station-days
the countdown beat a constant-interval guess seven times out of fifteen, and
the two worst losses were the two longest claims.

Two changes. `CYCLE_MAX_PERIOD_S` refuses any period above 45 minutes, which is
the same band the nightly check uses to decide whether a day had a tactical
oscillation at all; a detector claiming periods its own measurement job would
not credit is incoherent. `CYCLE_MIN_INTERVALS` raises the evidence needed from
two same-type intervals to three, so the third has to agree with the first two
and the variance test has something it can fail on.

### What it cost on synthetic signals

| True period | Lock share v0.5.0 → v0.5.1 | Period error |
|---|---|---|
| 5 min | 96.1 % → 95.6 % | unchanged |
| 10 min | 93.1 % → 91.7 % | unchanged |
| 15 min | 91.9 % → 89.7 % | unchanged |
| 20 min | 89.2 % → 86.4 % | unchanged |
| 25 min | 86.7 % → 83.3 % | unchanged |
| 30 min | 83.9 % → 79.7 % | unchanged |
| 35 min | 84.0 % → 79.8 % | unchanged |
| 40 min | 84.2 % → 79.8 % | unchanged |
| 50 min | 84.3 % → 0 % | refused by design |
| 60 min | 84.0 % → 0 % | refused by design |

The third interval costs half a point of lock share at five minutes and three
to four points from 20 minutes up, with the period itself recovered exactly as
well as before. It buys more than it costs on structureless wind:
over twenty six-hour runs per class, a random walk is called oscillating
11.7 % of the time under v0.5.0 and 1.0 % under v0.5.1, and red noise falls
from 5.4 % to 4.1 %. Two alternating wiggles are something noise produces
readily; three consistent intervals are not.

The false-gradient rate on 50 and 60 minute oscillations stays at 2 to 4 %
even though no cycle is locked there any more. That guard is carried by the
adaptive rapid-shift threshold, not by the cycle, which is the right division
of labour: the threshold needs no period estimate to work.

### What it did on the real days

| Day | Station | Claimed cycle | Claim share | Countdown vs constant |
|---|---|---|---|---|
| 2026-12-02 | skallen | 106.2 → 18.1 min | 19.8 → 3.4 % | 1.44 → 1.10 |
| 2026-12-02 | hamneskar | 46.6 → 16.9 min | 5.4 → 2.0 % | 1.31 → 1.10 |
| 2026-12-02 | ringhals | 11.7 → 10.8 min | 11.3 → 9.4 % | 0.65 → 0.84 |
| 2026-12-02 | vinga | 12.4 → 11.8 min | 8.4 → 6.2 % | 0.71 → 0.84 |
| 2026-12-01 | hamneskar | 27.0 → 26.9 min | 8.5 → 7.5 % | 1.26 → 1.23 |

Over all fifteen station-days: claim share 7.8 % → 5.9 %, the share of output
calling the wind oscillating or mixed 1.6 % → 0.3 %, extreme over-count
unchanged at 0.80 to 1.06, lifted tack unchanged at 83 % of about 4050 calls.
The countdown beats a constant guess on eight of fifteen station-days instead
of seven, median ratio 1.01 → 0.99.

That last pair of numbers is the honest limit of this change. The ceiling
removes the absurd claims and cuts the claim rate on frontal wind by a factor
of three to six, but it does not make the countdown good on gradient wind: it
is still roughly even with answering "the median interval" every time. The
worst single station-day, skallen on 2026-11-30 at 1.50, is untouched, because
it claims 12.9 minutes for 1.4 % of the day — a small sample scoring badly, not
a period the ceiling has any opinion about.

One guess that the measurement refuted: the over-long claim also widens
`detectRapidShift`'s recent window to three quarters of a cycle, so an
80-minute window should have been swallowing fronts. Over the three days
gradient episodes went 80 → 78 with 42 persisting either way, so on this data
it was not happening. The ceiling bounds that window as a side effect, and
that is all that can be claimed for it.

## Still owed

A benchmark against an oscillating day. The right dataset is a spring or summer
afternoon with a thermal gradient, ideally with the boat's own masthead feed
alongside the stations, and the scripts here will score it without modification.
Everything above establishes that the detector works on oscillations it is given
and no longer invents them when it is not, but the periods it prefers on real
wind have not been checked against a case where the right answer is known. Three
nights of unattended checks, 2026-11-30 through 2026-12-02, all came back
gradient-day, so the wait continues.

A countdown worth trusting on gradient wind. On fifteen station-days it is even
with answering "the median interval" every time. That is the expected result on
wind with no oscillation to predict, and the claim rate is now low enough that
it is rarely asked, but it is not evidence that the prediction works. The
oscillating day above is what would settle it.

`speedCorrelated` has never fired on live data, across all three days.

## Reproducing

```
npx mocha test/*.js
```

```
node bench/synthetic.js > bench/results/synthetic-v0.5.1.json
```

```
node bench/sweeps.js > bench/results/sweeps-v0.5.1.json
```

```
node bench/replay.js bench/data vinga hamneskar skallen mitholmarna ringhals > bench/results/replay-viva-2026-11-30-v0.5.1.json
```

Prefix any of those with `ANALYZER=bench/baseline/windshiftAnalysis.v0.4.1.js`
or `ANALYZER=bench/baseline/windshiftAnalysis.v0.5.0.js` to rerun it against an
earlier build.

The later days replay from the nightly check's own archive, which keeps each
day's exported series gzipped:

```
mkdir -p /tmp/d && for f in ../windshift-daily/days/2026-12-02/raw/*.csv.gz; do zcat "$f" > "/tmp/d/$(basename "$f" .gz)"; done
```

`bench/data` holds the exported station series. To export a fresh day from the
QuestDB instance on the Pi, per station and path:

```
curl -s -G 'http://localhost:9000/exp' --data-urlencode "query=SELECT ts, value FROM signalk WHERE ts > dateadd('h', -26, now()) AND path = 'environment.observations.viva.vinga.wind.directionTrue' ORDER BY ts"
```
