# add-router-track: Tasks

## 1. copperhead side (in copperhead, change add-autoroute-stage)

- [x] 1.1 `copperhead route [--write] [--json]`: LLM-free and network-free, routes the configured board through the routing engine. It writes only with `--write`, and only when the route adds no DRC finding. Its JSON carries the outcome, the unrouted counts before and after, the copper added, the router identity and the introduced findings. Verify: a copperhead test on its route fixture, with a fake adapter, asserts the JSON shape and that nothing is written without `--write`.
- [ ] 1.2 Pin the copperhead version that ships `route` in `package.json` (a suite-version event). Verify: `npm install` resolves it and `npx copperhead route --help` runs.

## 2. Standard and schemas

- [x] 2.1 STANDARD.md:
  - §1 narrows the non-claim to the model track;
  - §2.1 adds `mode: route`;
  - §6 adds `unrouted_max`;
  - §13 adds router records;
  - new §16 "The router track" states R1 to R7.

  Verify: `npm run lint:md` is clean, and every R-decision is cited from §16.
- [x] 2.2 Schemas:
  - `task.schema.json`: the `route` mode;
  - `assertions.schema.json`: `unrouted_max`;
  - `result.schema.json`: `subject` (model or router), with the router stamp fields (engine, version, threads, maxPasses, jarSha256, javaMajor).

  Verify: schema tests accept a router record and reject one with neither `model` nor `subject`.

## 3. Start states

- [x] 3.1 `make-start-patch.ts --strip-routing <task>`. It removes every top-level track, arc and via, every teardrop zone, every copper shape on a net (by code or by name) and every zone fill, by splicing blocks out. It records the refilled baseline into `task.json`. Verify: re-running gives the same patch byte for byte; the L3 leak check passes; on `copperheadhq-tps5430-buck` the patch removes the 48 teardrop zones and the 23 copper shapes on nets.

## 4. Runner and scorer

- [x] 4.1 `lib/router.ts` and `--mode route` in `benchmark.ts`:
  - drive `copperhead route --write --json` in the sandbox, under `caps.wallClockSec`;
  - write the record with `subject` and a zero cost.

  Verify: a test with copperhead's route stubbed records a router subject and both hashes.
- [x] 4.2 Verdicts:
  - router unavailable is `unscoreable`;
  - a router error is a `fail` with category `router-error` and the log tail.

  Verify: tests with stubbed unavailable and crashing routes.
- [x] 4.3 `unrouted_max` in `lib/assertions.ts`, reading the end-state DRC with zones refilled when the task asks. Verify: unit tests for pass at 0, fail at 1 with the connection named.
- [x] 4.4 Rescore router records offline. Verify: `--rescore` on a router record reproduces its verdicts with no router installed.

## 5. Tasks

- [x] 5.1 Four router tasks: `route-microphone-board`, `route-tps5430-buck`, `route-dmxsun-baseboard` and `route-mikoto`. Each has `task.json`, `assertions.json` (R4's four required assertions), `start.patch`, and a `README.md` stating the fixture, what was stripped and the baseline. Verify: `npm run validate` passes.
- [x] 5.2 A separate router suite version (R8): `ROUTER_SUITE_VERSION` 0.1.0 stamps route records, and the model suite stays 0.8.0. Verify: the checked-in model records stay comparable, and the leaderboard tests pass.

## 6. Reports and showcase

- [x] 6.1 The router table in the generated report, kept apart from the model rows (R1, R5, R7):
  - strict pass and completion per fixture and router version;
  - wall-clock time beside them;
  - the determinism flag from the two repeats.

  Verify: a regeneration check like `LEADERBOARD.md`'s.
- [x] 6.2 `scripts/render-routing.ts`: start, human and routed copper SVGs per router task, into `site/public/routing/<task-id>/`, plus a check that fails on drift. Verify: the check passes after a regeneration and fails after a hand edit.
- [x] 6.3 The `/routing` page and its component: the three renders per task beside the run's figures, the router stamp, and a note on what the track does not claim. Verify: `npm run site` builds, and the page lists every router task.

## 7. Record the first runs

- [x] 7.1 Run the four tasks, two repeats each, with Freerouting 2.6.0 and Java 25. Commit the records and renders. Verify: `--rescore` reproduces them, and the router table and `/routing` regenerate unchanged.

## Workflow follow-up

- `antmicro-jetson-orin-baseboard` as a fifth router task, once its run time is measured.
- PicoPD (MIT, KiCad 7) as a new fixture, after FIXTURES.md section 7 vetting.
- Report Freerouting's DSN crash on the microphone board's outline upstream.
