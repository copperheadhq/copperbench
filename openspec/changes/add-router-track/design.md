# add-router-track: Design

## Context

- **What is under test.** copperhead's routing engine (copperhead change `add-autoroute-stage`) routes a board on a scratch copy:
  - it exports a Specctra DSN through KiCad's own pcbnew, after adding keepouts for what the DSN omits (the board edge's clearance, copper graphics with no net, unplated holes);
  - it runs a router adapter (Freerouting 2.6.0, one thread, telemetry and neck-down off);
  - it imports the session and splices only the new tracks, arcs and vias into the original text;
  - it refreshes pour fills and reads the result back through KiCad.

  It refuses a route that adds a DRC finding. A router run on one DSN at one thread is byte-reproducible (copperhead task 1.3).
- **What copperbench has today.**
  - Vetted fixtures (FIXTURES.md), start patches that remove routing without leaking it (`make-start-patch.ts`, L2 to L5), and `verification.refillZones`.
  - Baseline-relative DRC assertions, and the layout vocabulary.
  - Records keyed by model.
- **What the sweep found on the four small fixtures** (copperhead, 2026-12-02, kicad-cli 10.0.8, Freerouting 2.6.0, Java 25):

  | Fixture | Connections | Routed | Added by the route |
  | --- | --- | --- | --- |
  | openlighting-dmxsun-baseboard | 78 | 78 | 7 `starved_thermal` (before the strip fix) |
  | copperheadhq-tps5430-buck | 35 | 34 | 1 `starved_thermal`; a GND pour island left |
  | zhiayang-mikoto | 119 | 81 | none |
  | antmicro-microphone-board | 13 | — | Freerouting fails to read its concave rounded outline (`convexPieces` is null) |

  These are the motivating numbers, not the recorded ones; the tasks record their own.

## Goals / Non-Goals

**Goals:**

- A re-runnable, offline-gradable measurement of copperhead's routing on real boards, which a router upgrade or an engine change can be compared against.
- Reuse the model track's machinery wherever it fits, so the two tracks stay one standard.
- A showcase that shows what the numbers mean, generated rather than hand-made.

**Non-Goals:**

- Ranking routers in general. The track measures routers as copperhead drives them, under its keepouts and refusals, and says so.
- Routing quality beyond DRC and completion: length, via count, crosstalk. Via count and track length are recorded for context, not scored.
- Agents that call `auto_route`. That is a model-track concern, and a `do` task can already exercise it.
- New fixtures. PicoPD (MIT) is a later change.

## Decisions

### R1: A second track inside the same standard, not a second benchmark

The router track reuses the task format, sandbox, start patches, verification and offline rescoring, so it lives in STANDARD.md as §16 rather than in a new repository. It is kept apart in three ways:

- by subject: a router record names no model;
- by headline: §16's figures, never §7's;
- by table: router records never enter `LEADERBOARD.md`'s model rows, and the reverse holds too.

§1's non-claim "copperhead performance" is narrowed to the model track.

Alternative: a separate benchmark. That would duplicate the fixture, patch and verification machinery, which is exactly what makes copperbench numbers comparable.

### R2: The task is fixed data, the start state is a stripped fixture

A router task's `setup.patch` is written by `make-start-patch.ts --strip-routing`. It removes everything a human routed:

- every top-level track, arc and via;
- every teardrop (KiCad 8 stores them as zones, and the zone filler cannot refill a board that keeps them);
- every copper shape on a net (some boards draw power copper as polygons on the net);
- every zone fill.

Footprints, pours (outlines only), rule areas and no-net copper graphics stay.

L3's leak check and L4's document redaction do **not** apply to router tasks, and the standard says so. Both exist so a model cannot read the answer out of the starting files. A router reads only the board's geometry through the DSN, never a document or a schematic, so neither protects anything. On real fixtures they misfire:

- Mikoto's removed track ends coincide with symbol coordinates in a different coordinate space.
- On TPS5430, redaction would have withheld 180 lines of design record the router never opens.

The strip itself is checked instead: the patched board holds no track, arc, via, teardrop or copper shape on a net.

The request is the same sentence on every router task: route every connection without moving parts. The patched baseline (DRC counts by type, unrouted count) is recorded in `task.json`, measured with zones refilled, as L5 requires.

The sweep shows why each removal is needed:

- **Teardrops left behind** blocked refill, and 106 clearance findings against stale GND fills followed (TPS5430).
- **Net copper shapes left behind** kept connections the router could not see as unrouted, ending at "a polygon".

### R3: The runner drives `copperhead route --write`, and records the router as the subject

`--mode route` runs `copperhead route --write --json` in the sandbox: copperhead's CLI, as a user runs it. It is LLM-free and network-free. Its JSON carries:

- the outcome;
- the unrouted count before and after;
- the copper added;
- the router identity (engine, version, threads, pass limit, DSN and SES sha256);
- the findings the route introduced.

The result record carries `subject: { kind: "router", engine, version, threads, maxPasses }` in place of `model`. The record also gains `java` (major version) and the router jar's sha256 in its comparability stamp, because the router's behaviour depends on both.

Cost is `0 USD` with `wallClockMs` recorded.

A run that copperhead reports as router-unavailable is `unscoreable`, never a `fail`, under §7's existing rule that a run measuring something other than the subject is unscoreable. A router error (the microphone board's DSN crash) is a `fail` of category `router-error`.

### R4: One new assertion, `unrouted_max`; the rest is the existing vocabulary

Completion needs a count, and nothing in §6 grades the unrouted count against a bound. `drc_clean` requires zero unrouted, but it also requires zero findings of any kind, which a real fixture's baseline makes unachievable.

`unrouted_max { max }` passes when the end-state DRC, with zones refilled when the task asks, reports at most `max` unrouted connections. A router task's required assertions are:

- `unrouted_max { max: 0 }`;
- `drc_no_new_violations` against the stripped baseline;
- `footprints_unmoved`;
- `files_touched_subset: [<board>]`.

Partial credit carries the completion figure.

Alternative: an `unrouted_ratio_min`. That's rejected, because a ratio hides which board failed; completion is computed in the report from the counts every record already stores.

### R5: Headlines and repeats

There are two headlines per (fixture, router version):

- **strict pass**, from the required assertions;
- **completion**, which is (baseline unrouted − end unrouted) / baseline unrouted, summed across tasks for the track figure. The track figure states its weighting inline.

Wall-clock time sits beside them, never as a score.

Repeats are 2 rather than §8's N. The router is deterministic at one thread, so the second repeat is a determinism check: differing SES hashes between the two repeats are reported as a consistency failure.

### R6: The showcase is generated

`scripts/render-routing.ts` renders three copper views per router task with the reference `kicad-cli` (`pcb export svg`, copper layers, silkscreen and Edge.Cuts):

- the start state, from a fresh sandbox;
- the human-routed fixture;
- the routed end state, from the preserved sandbox.

The SVGs are written to `site/public/routing/<task-id>/`. The `/routing` page reads them beside the router records.

A check regenerates the SVGs and fails when they differ from the committed ones, exactly as `LEADERBOARD.md` is checked. Renders come only from fixtures, which are licence-vetted, so the page republishes only what the repository may redistribute.

### R8: The router track versions apart from the model track

The standard's rule that a vocabulary or task edit bumps `suiteVersion` exists so records graded under different rules never share a row. The tracks already never share a row (R1), so a router-track edit cannot change what a model record means.

So router records carry `ROUTER_SUITE_VERSION`, and segregation and rescoring compare each record against its own track's version. Measured consequence: under one shared version, this change's bump to 0.9.0 segregated all 0.8.0 model records, and the model leaderboard rendered empty.

### R7: Comparability

Router records merge into one row only when they agree on:

- `schemaVersion`, `suiteVersion`, the task manifest and fixture hashes;
- the `kicad-cli` major version;
- the router engine and version, and the router jar hash;
- the Java major version.

Anything else renders in a separate, labelled section, per §9.

## Risks / Trade-offs

- **A router bug reads as a copperhead bug.** The microphone board fails inside Freerouting's DSN reader. The record names the failure category and the router's last log lines, and the page says which side failed.
- **Java and the jar are environment, not repository.** Like `kicad-cli`, they are stamped, not vendored: Freerouting is GPL-3.0, and copperbench never redistributes it.
- **Completion invites gaming by partial routing.** A router that routes nothing adds no findings. So strict pass requires `unrouted_max 0`, and completion is reported beside it, never as a substitute.
- **The Jetson baseboard may exceed any sensible cap.** It joins the track only with a measured run time, under its own `caps.wallClockSec`.
