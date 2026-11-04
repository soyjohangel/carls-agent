# Soak validity criteria — pre-registered

Written and committed **before** the Phase 3 soak was started. These thresholds
must not be edited after seeing results; doing so would invalidate the
measurement. If a run is INVALID, the correct response is to report why, not to
relax the criterion.

## Host preconditions (checked before the daemon starts)

| Criterion | Value | On violation |
| --- | --- | --- |
| Available memory | ≥ **700 MiB** | refuse to start, exit 2, verdict `NOT_RUN` |
| Load average per CPU | ≤ **0.5** | refuse to start, exit 2, verdict `NOT_RUN` |
| Exclusive host gate lock | must be acquired | contended ⇒ exit 3, nothing runs |

The soak, `pnpm test`, `pnpm acceptance:all` and `verify-clean.sh` all take the same
lock, so heavy work cannot overlap the measurement.

## Measurement validity (decided after the run)

| Criterion | Value | Meaning |
| --- | --- | --- |
| Target duration | ≥ **7200 s** | a shorter run is not the commissioned soak |
| Expected sampling interval | **5 s** | nominal cadence used to compute lost time |
| Stall threshold | gap > **60 s** | any inter-sample gap above this is a stall |
| **Maximum stalled fraction** | **5 %** of wall duration | above this the measurement is `INVALID` |
| **Maximum single stall** | **120 s** | any single gap above this is `INVALID` on its own |
| Minimum samples | ≥ 2 | fewer gives no interval evidence |
| Daemon liveness | must not exit | an exit during the run is `INVALID` |

Stalled seconds are computed as `Σ(gap − 5 s)` over gaps above the stall threshold,
so only time lost beyond the nominal cadence is counted.

## Outcome, kept separate from validity

| Term | Definition |
| --- | --- |
| `measurementValidity` | `VALID` only if every criterion above holds |
| `outcome` | `PASS` only if iteration failures = 0 |
| `validity` | `VALID` only if measurement is valid **and** outcome passed |

A valid measurement can still reveal a real product failure. An invalid
measurement says nothing about product quality in either direction.

## What may be quoted, and what may not

- **Durability** observations (daemon stayed alive, state persisted, no crash, RSS
  and descriptor trend) may be reported from any run, explicitly labelled with the
  achieved duration and sample count, and with the stall windows disclosed.
- **Throughput and latency percentiles** may be quoted **only** from a `VALID`
  run. From an `INVALID` run they must not be presented as performance results.
- Every percentile is reported with its **n** and the method (nearest-rank on the
  collected samples). No synthetic throughput number stands in for product quality.

## What this soak cannot establish, regardless of verdict

- It does **not** demonstrate multi-day endurance. Two hours is a bounded window.
- It does **not** demonstrate quality with real models. The soak runs with a
  provider configured **without credentials**; no model is contacted. It exercises
  daemon durability and run churn, not reasoning quality.
- It does **not** demonstrate multi-host or distributed behaviour. Host B is
  excluded from Phase 3 because its sandbox cannot mount `/proc`.

## Known measurement hazard on this host

The sandbox may suspend processes between operator interactions. Such a suspension
appears as an inter-sample gap and is therefore counted as a stall, which will
correctly render the measurement `INVALID`. That is a property of the measurement
environment, **not** evidence about the daemon, and it must be reported as such
rather than hidden or thresholded away.
