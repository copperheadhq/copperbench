# add-router-track: Proposal

## Why

copperhead now routes boards. Its routing engine (copperhead change `add-autoroute-stage`, issue #541) delegates the search to an external autorouter on a scratch copy. It splices only new copper into the board and refuses any route that adds a DRC finding. Nothing in copperbench measures it, and the numbers so far are scattered across a working session:

- On copperbench's own vetted fixtures, with each board's tracks, vias and teardrops stripped and then re-routed by Freerouting 2.6.0 through copperhead:
  - `openlighting-dmxsun-baseboard`: 78 of 78 connections routed.
  - `copperheadhq-tps5430-buck`: 34 of 35 routed, with one GND pour island left.
  - `zhiayang-mikoto`: 81 of 119 routed, and the route added no DRC finding.
  - `antmicro-microphone-board`: Freerouting could not read the board's concave rounded outline.
- Each fix to the engine moved these numbers. The keepouts for the board edge, copper graphics and unplated holes, and turning off neck-down, each changed results by tens of findings. Without a fixed, re-runnable record, a regression in the engine or a router upgrade would go unnoticed.

copperbench already has what this needs: real fixtures vetted for licence and baseline, start patches that remove routing without leaking it, zone refill in verification, and offline grading. Routing is also the cleanest possible fit for rule one, because the subject under test is deterministic and calls no model.

## What Changes

- **A second track, the router track, beside the model track.**
  - It measures copperhead's routing engine and the router behind it, on real fixtures, with no model in the loop.
  - STANDARD.md §1 currently lists "copperhead performance" as a non-claim. That changes for this track only, and the track is reported separately: router results never enter the model leaderboard, and model results never enter the router table.
- **Router tasks are data, like every other task.**
  - A router task is `mode: "route"`, `expectedOutcome: "edit"`, with a `setup.patch` that strips the fixture's routing. That covers tracks, arcs, vias, teardrops and copper shapes on nets, plus zone fills.
  - `verification.refillZones` is set, and the task records a baseline measured on the stripped board.
  - The request is fixed: route every connection, without moving parts.
- **The runner drives copperhead's new `copperhead route --write`** in the sandbox. It is LLM-free, network-free, and routes only through the configured router.
  - The result record names the router instead of a model: engine, version, threads, pass limit, and the DSN and SES hashes copperhead returns.
  - Cost is wall-clock time; no money is spent.
- **One new assertion type: `unrouted_max`** (`max`, a count). It passes when the end-state DRC reports at most that many unrouted connections. Grading reuses the existing vocabulary for the rest:
  - `drc_no_new_violations` against the stripped baseline;
  - `footprints_unmoved`;
  - `files_touched_subset`, limited to the board.
- **Router track headlines.** These are two figures, per fixture and per router version, never blended with the model track:
  1. **Strict pass rate:** fully routed, with no new DRC finding.
  2. **Completion:** connections routed over connections to route.

  Wall-clock time is reported beside them, never as a score.
- **A showcase page on the site, `/routing`.** For each router task it shows the stripped board, the human-routed original and the routed result as copper renders, with the run's figures beside them.
  - `scripts/render-routing.ts` generates the renders from preserved sandboxes, using the reference `kicad-cli`.
  - The renders are committed under `site/public/routing/`, and a check fails when they differ from a regeneration, as for `LEADERBOARD.md`.
- **The first router tasks are the four small vetted fixtures:** `antmicro-microphone-board`, `copperheadhq-tps5430-buck`, `openlighting-dmxsun-baseboard` and `zhiayang-mikoto`. `antmicro-jetson-orin-baseboard` follows once its run time under the wall-clock cap is measured.
- **No new fixture in this change.** The re-route sweep also used five EDA Bench boards, and §3 of FIXTURES.md excludes three of them:
  - two are TAPR OHL 1.0 (reciprocal);
  - one is GPL-3.0;
  - one has a legacy KiCad 5 schematic.

  The fifth, `centydev/PicoPD` (MIT, KiCad 7), is a candidate for a later change after a full section 7 vetting. Their renders are not published here.
- **The router track gets its own suite version** (`ROUTER_SUITE_VERSION`, starting at 0.1.0). The model suite stays at 0.8.0. Bumping the shared suite version for router-only tasks and an assertion no model task uses would have segregated every published model record, emptying the model leaderboard, for a change that grades none of them.

## Capabilities

### New Capabilities

- `router-benchmark`: router tasks, the route runner, router result records, the router track's headlines and its showcase page.

### Modified Capabilities

- `model-benchmark`:
  - the standard's scope gains the router track;
  - `mode` gains `route`;
  - the closed vocabulary gains `unrouted_max`;
  - the model leaderboard explicitly excludes router records.

## Impact

- **STANDARD.md:** §1 scope and non-claims; §2.1 `mode`; §6 vocabulary (`unrouted_max`); §7 scoring (router headlines); §13 records; and a new §16 "The router track".
- **schema:**
  - `task.schema.json`: the `route` mode;
  - `assertions.schema.json`: `unrouted_max`;
  - `result.schema.json`: a `subject` that is either a model or a router.
- **scripts:**
  - `benchmark.ts`: a `--mode route` run, and rescore of router records;
  - `lib/agent.ts` or a new `lib/router.ts`: drive `copperhead route`;
  - `lib/assertions.ts`: `unrouted_max`;
  - `make-start-patch.ts`: a `strip-routing` start state;
  - `lib/leaderboard.ts`: a separate router table;
  - new `render-routing.ts`.
- **site:** a `/routing` page and its components; the renders under `site/public/routing/`.
- **Depends on copperhead:** the routing engine and the `copperhead route` command (copperhead change `add-autoroute-stage`), and a version pin that includes them. Running the track needs Java and the Freerouting jar. The runner checks for them, and on a machine without them the track reports `unscoreable`, never a fail.
