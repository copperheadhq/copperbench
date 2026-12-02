# router-benchmark — Delta Spec

## Purpose

The router track measures copperhead's routing engine, and the autorouter it drives, on real vetted fixtures with no model in the loop: how much of a stripped board it routes, and whether the route adds any DRC finding.

## ADDED Requirements

### Requirement: A router task starts from the fixture with its routing stripped

A router task SHALL declare `mode: "route"`, `expectedOutcome: "edit"`, `verification.refillZones: true`, and a `setup.patch` written by `make-start-patch.ts --strip-routing`. The patch SHALL remove every top-level track, arc and via, every teardrop zone, every copper shape on a net, and every zone fill, and SHALL keep footprints, pour outlines, rule areas and no-net copper graphics. The task SHALL record the patched board's DRC baseline, with its unrouted count, measured with zones refilled.

#### Scenario: Nothing routed survives the strip (R2)

- **WHEN** the start patch of a router task is applied to its pinned fixture
- **THEN** the patched board holds no track, arc, via, teardrop or copper shape on a net, and no file other than the board is changed

#### Scenario: A router start state is not leak-checked (R2)

- **WHEN** a removed track's end coincides with a coordinate in the schematic, a document or another board item
- **THEN** validation of the router task does not fail on it, because the router reads only board geometry

#### Scenario: The baseline counts what there is to route (R2)

- **WHEN** a router task is validated
- **THEN** its recorded baseline's unrouted count equals the unrouted count the reference `kicad-cli` reports for the patched board with zones refilled

### Requirement: The router runner drives copperhead's route command

`--mode route` SHALL run `copperhead route --write --json` in the task's sandbox, calling no model and reaching no network. The result record SHALL name its subject as a router (engine, version, threads, pass limit) in place of a model, SHALL carry the DSN and SES hashes copperhead reports, and SHALL record wall-clock time with a cost of zero.

#### Scenario: Routing a stripped fixture (R3)

- **WHEN** `npm run benchmark -- --mode route` runs a router task on a machine with the router installed
- **THEN** the sandbox's board holds the routed copper, and the record names the router and both interchange hashes

### Requirement: A missing router is unscoreable and a crashing router fails

A run copperhead reports as router-unavailable SHALL be `unscoreable`. A router that exits with an error SHALL be a `fail` of category `router-error`, recording the router's last log lines.

#### Scenario: No router installed (R3)

- **WHEN** the router task runs where Java or the router jar is missing
- **THEN** the record's verdict is `unscoreable`, it names what is missing, and the run enters no headline

#### Scenario: The router crashes on a board (R3)

- **WHEN** the router exits with an error reading the exported DSN
- **THEN** the verdict is `fail`, the category is `router-error`, and the record carries the router's last log lines

### Requirement: Router tasks are graded on completion and on what the route added

A router task SHALL require `unrouted_max` with `max: 0`, `drc_no_new_violations` against its stripped baseline, `footprints_unmoved`, and `files_touched_subset` naming only the board.

#### Scenario: A full, clean route passes (R4)

- **WHEN** the routed board has no unrouted connection, no DRC finding beyond the stripped baseline, every footprint where it was, and only the board changed
- **THEN** the task verdict is `pass`

#### Scenario: A partial route fails, and its completion is kept (R4)

- **WHEN** the routed board has 38 of 119 connections unrouted and adds no finding
- **THEN** the verdict is `fail`, and the record holds the baseline and end-state unrouted counts from which completion is computed

### Requirement: The router track reports its own headlines, in its own table

The router track SHALL report, per fixture and router version, strict pass rate and completion (connections routed over connections to route), with wall-clock time beside them and never as a score. A track-wide completion figure SHALL state its weighting inline. Router records SHALL never enter the model leaderboard's rows, and model records SHALL never enter the router table.

#### Scenario: Completion is shown beside a failing strict pass (R5)

- **WHEN** a router task routes 81 of 119 connections
- **THEN** the router table shows a strict fail and a completion of 81/119 for that fixture and router version

### Requirement: Router records merge only when their router and environment agree

Router records SHALL merge into one row only when `schemaVersion`, `suiteVersion`, the task manifest and fixture hashes, the `kicad-cli` major version, the router engine and version, the router jar hash and the Java major version all agree.

#### Scenario: Two router versions are not averaged (R7)

- **WHEN** records exist for Freerouting 2.6.0 and 2.7.0 on the same task
- **THEN** they render as separate, labelled rows, and no figure combines them

### Requirement: Router runs are repeated to check determinism

A router task SHALL run twice per router version. When the two repeats' SES hashes differ, the report SHALL flag the pair as a consistency failure naming the task.

#### Scenario: A nondeterministic router is caught (R5)

- **WHEN** two repeats of a router task produce different SES hashes
- **THEN** the report names the task and both hashes as a consistency failure

### Requirement: The routing showcase is generated from records and fixtures

The site SHALL have a `/routing` page showing, for each router task, copper renders of the stripped start, the human-routed fixture and the routed end state, beside that run's headline figures. The renders SHALL be produced by `scripts/render-routing.ts` with the reference `kicad-cli` from fixtures and preserved sandboxes only, and committed under `site/public/routing/`. A check SHALL fail when a committed render differs from its regeneration.

#### Scenario: A hand-edited render is caught (R6)

- **WHEN** a committed render under `site/public/routing/` is edited by hand
- **THEN** the render check fails, naming the file

#### Scenario: Only redistributable designs are shown (R6)

- **WHEN** the showcase is built
- **THEN** every render on it comes from a fixture vetted under FIXTURES.md section 3
