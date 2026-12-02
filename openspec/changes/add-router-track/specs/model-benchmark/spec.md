# model-benchmark — Delta Spec

## ADDED Requirements

### Requirement: The standard covers a router track beside the model track

The standard's scope SHALL include the router track (§16), which measures copperhead's routing engine and the router it drives with no model in the loop. The non-claim that copperbench does not measure copperhead's performance SHALL apply to the model track only. A task's `mode` SHALL accept `route` in addition to `do`, `create`, `sync` and `check`, and a `route` task SHALL be graded by the same vocabulary, sandbox, start-patch and verification rules as any other task.

#### Scenario: A route task validates as a task (R1)

- **WHEN** `npm run benchmark -- --validate` runs over a suite holding `route` tasks
- **THEN** each is validated like any other task, its fixture hash and start patch included

#### Scenario: The model leaderboard ignores router records (R1)

- **WHEN** `LEADERBOARD.md` is regenerated from a results tree holding both model and router records
- **THEN** its model rows are computed from model records alone

### Requirement: The vocabulary grades a bound on unrouted connections

The closed vocabulary SHALL include `unrouted_max` with a `max` count argument, which passes when the end-state DRC, run with zones refilled when the task sets `verification.refillZones`, reports at most `max` unrouted connections. Only router tasks use it, so adding it SHALL bump the router suite version and SHALL NOT bump the model suite version.

#### Scenario: A fully routed board passes (R4)

- **WHEN** a task asserts `unrouted_max` with `max: 0` and the end-state DRC reports no unrouted connection
- **THEN** the assertion passes

#### Scenario: Model records stay comparable (R8)

- **WHEN** the router track adds a task or `unrouted_max`
- **THEN** every model record stamped with the current model suite version stays comparable, and only router records compare against the router suite version

#### Scenario: One connection left fails (R4)

- **WHEN** the end-state DRC reports one unrouted connection
- **THEN** `unrouted_max` with `max: 0` fails, and its detail names the connection
