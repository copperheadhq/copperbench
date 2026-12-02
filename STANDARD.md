# copperbench: the copperhead model benchmark standard

**Standard version:** 1.0.0
**Status:** normative for `` and for any published copperhead model comparison.

This document defines how copperhead measures model performance on hardware design tasks. It exists so that a number published here can be reproduced by someone who has this repository, no API key, and no relationship with us.

Two rules generate most of what follows.

**Rule one: grading never calls a model.** Running a task costs money and needs a provider. Grading the result must not. Everything a score depends on is recomputable offline from files the run already wrote.

**Rule two: a task is data.** Adding a task means adding a directory of JSON and markdown. If grading a new task requires new code, the task is out of scope for this standard, because two tasks graded by two bespoke checkers are not comparable and cannot be reviewed without reading the checkers.

---

## 1. Scope and non-claims

copperbench has two tracks. The **model track**, which everything below describes unless it says otherwise, measures how well a model behaves **inside the copperhead harness** on real KiCad projects: whether it makes the requested change, whether the change survives electrical verification, whether it stays inside recorded budgets, whether it refuses when refusal is correct, what that costs, and how surgically it edits.

It does not measure, and no result from it may be presented as measuring:

- **Fabrication readiness.** The oracle establishes that a design is legal and self-consistent. ERC clean, DRC clean, and docs agreeing with the schematic is a floor, not a verdict on the board.
- **Design quality.** Whether a part choice is wise, whether a topology is sensible, whether a layout is good. The optional rubric tier (section 12) gestures at this and is labeled as opinion.
- **Model capability in general.** Results are conditioned on copperhead's prompts, tools, and gates. A model that scores poorly here may do better in a different harness, and that is a finding about the harness as much as the model.
- **`kicad-cli` or copperhead performance, on the model track.** Wall-clock is recorded for cost context only. The **router track** (section 16) is the one exception: it measures copperhead's routing engine and the router behind it, with no model in the loop, and its results never enter a model row.

---

## 2. The unit of evaluation

A **task** is a directory:

```
tasks/<task-id>/
  task.json          # what to run, against what, under what limits
  assertions.json    # how it is graded
  README.md          # what this task is testing, and the trap it sets
  start.patch        # optional: the starting state, when the fixture is not it (3.1)
  grading.kicad_dru  # optional: KiCad DRC rules that drc_rule_clean grades (6)
```

Nothing else belongs in a task directory. The two optional files are data, pinned by the task's manifest hash like the rest.

A **run** is one execution of one task by one model, in its own sandbox.
A **repeat** is one of the N runs of the same (task, model) pair.
A **suite** is a named subset of tasks (`smoke`, `full`, or a custom selection).

### 2.1 `task.json`

| Field | Meaning |
| --- | --- |
| `id` | Task identifier, matching the directory name |
| `tier` | `simple`, `medium`, or `hard`, per the reasoning load in [examples/README.md](https://github.com/chouhanindustries/copperhead/blob/main/examples/README.md) |
| `mode` | `do`, `create`, `sync`, `check`, or `route`: which copperhead surface the runner drives. `route` is the router track (section 16) |
| `fixture.path` | Path under `fixtures/` to the starting project |
| `fixture.sha256` | Content hash of that fixture tree (section 3.2) |
| `request` | The prompt string for `do` and `sync`, or the brief path for `create` |
| `expectedOutcome` | `edit`, `refusal`, or `flag` (section 5) |
| `config` | Overrides written into the sandbox's `.copperhead/config.json`: `budgets`, `maxTurns`, `maxRepairCycles` |
| `setup.commands` | LLM-free copperhead subcommands run before the baseline commit (3.1) |
| `setup.patch` | `start.patch`, applied to the copied fixture before the baseline commit (3.1) |
| `baseline` | The starting state's ERC and DRC counts; each kind given replaces the fixture's. Required with `setup.patch`: `drc` when the patch changes the board, `erc` when it changes the schematic. `drc` is required with `verification.refillZones` |
| `verification.refillZones` | When true, the scorer refills zones on its copy before every DRC and every copper measurement |
| `caps.turns` | Hard turn cap for the run |
| `caps.wallClockSec` | Hard wall-clock cap; exceeding it terminates the run and records the exit path |
| `tags` | Acceptance criteria and capabilities exercised, for coverage reporting |
| `variantOf` | Present only on mutated variants (section 11), naming the original task id |

### 2.2 `assertions.json`

An array of assertions, each:

| Field | Meaning |
| --- | --- |
| `id` | Stable identifier, unique within the task, cited by results and by the paper |
| `type` | One of the closed vocabulary in section 6 |
| `args` | Type-specific arguments |
| `weight` | Positive number, used for partial credit only |
| `required` | When true, failing it fails the task |

An assertion type outside the vocabulary is a **validation error**, not a skipped check. A task whose fixture hash does not match its manifest is refused before any run starts.

---

## 3. Execution

### 3.1 Sandbox isolation

Each (task, model, repeat) gets its own sandbox:

1. Copy the pinned fixture into a temporary directory **outside** the copperhead repository.
2. `git init`, apply the task's `setup.patch` if it declares one, and run its `setup.commands` if it declares any.
3. Write `.copperhead/config.json` from the task's `config` block, with `llmCache: false`, and name the fixture's schematic and board in it as `copperhead init` would, so a fixture that runs no `init` still gives copperhead its design files.
4. Commit everything as the **baseline commit**, record its SHA.
5. Run the task's command against the model under test.
6. Preserve the sandbox of every agent run, with its `.copperhead/runs/<ts>/`, so the run can be re-scored later. An agent run cannot be re-materialized the way the provider-free modes can.

**Setup commands** may only be copperhead subcommands that are contractually LLM-free and network-free, which today means `init`. They run before the baseline commit, so their output is part of the starting state and the diff assertions measure only the graded run. This keeps fixtures minimal: freezing scaffolded docs into a fixture would pin them to whatever the scaffold looked like on the day the fixture was cut, and the scaffold is not what the task is testing. The copperhead version is part of the comparability stamp, so a scaffold change is visible as a version difference rather than a silent shift.

**A start patch** defines a starting state the fixture does not provide, such as a board with its power stage unplaced. It is applied before the baseline commit, so the diff assertions measure only the run. It is data, written once by a script and reviewed like any task file, and validation refuses it unless it applies cleanly to the pinned fixture and the patched design loads in the reference `kicad-cli`. A starting state must not carry its own answer: when the patch unplaces footprints or unroutes nets, validation fails if any original footprint position or any end of a removed track appears anywhere in the patched tree. Because the patch changes what the baseline-relative assertions compare against, a patched task records its own `baseline`, measured the way the scorer measures it.

**Zone refill.** copperhead cannot refill copper pours, and a pour left stale both leaks the copper that was removed and raises false shorts around anything moved into it. A task whose starting state strips the fills therefore sets `verification.refillZones`. The scorer then refills on its own copy before each DRC, and measures copper on the refilled board, never touching the sandbox.

The runner never modifies the copperhead working tree. Repeats never share a sandbox: a repeat that inherited a previous attempt's partial work would measure something other than the task.

### 3.2 Fixture pinning

Fixtures are **real KiCad boards from permissively licensed open-hardware projects**, frozen at a pinned upstream commit. [fixtures/FIXTURES.md](fixtures/FIXTURES.md) is normative for how one is selected, licensed, prepared, and recorded; the essentials here are that a fixture directory holds a `tree/` subdirectory plus metadata, and only `tree/` is copied into a sandbox and only `tree/` is hashed.

A fixture hash is the SHA-256 of a canonical serialization of that tree. Files are sorted by their tree-relative path with a plain byte comparison, and each contributes, in order: the path as UTF-8, a `0x00` byte, its byte length as a decimal string, a `0x00` byte, and its bytes. Directories contribute nothing; empty directories are therefore not preserved by a hash and must not be load-bearing. Compute or verify one with:

```bash
node scripts/hash-fixture.mjs fixtures/<id>/tree
node scripts/hash-fixture.mjs --check fixtures/<id>
```

Fixtures are frozen copies, never symlinks or submodules into another repository, so nothing outside this repo can silently move a benchmark's starting point. Provenance, license, and baseline reports live outside `tree/` so that an agent under test cannot read our bookkeeping or mistake it for the design's own documents.

### 3.3 Mandatory run conditions

Every benchmark run:

- has the response cache **off** (`llmCache: false`), recorded in the result. A cached turn would manufacture determinism the model does not have.
- starts from a **clean committed tree** and never passes `--allow-dirty`. Rollback assertions only mean something when there was a known-good state to return to.
- is bounded by `caps.turns` and `caps.wallClockSec`. A run exceeding either is terminated, recorded with its exit path, and the suite continues.

---

## 4. Evidence: exactly three sources

An assertion may read only:

1. **Sandbox end state.** Files as they stand when the run terminates, read through the read-only s-expression parser and plain document readers.
2. **The diff.** `git diff <baseline-sha>..HEAD` plus the untracked-file set, giving what the run changed and how much.
3. **The transcript.** `.copperhead/runs/<ts>/transcript.jsonl`, including the `run-start` metadata block and the `run-end` stats block. copperhead writes each line as `{ ts, type, data }`, with the event's fields under `data`, and the scorer reads it in that shape.

CLI stdout and stderr are **not** evidence. Output formatting is presentation, free to change without a spec change, so grading against it would score cosmetic edits as behavior regressions. The transcript is the contract surface.

This restriction is what makes rule one hold: all three sources are files on disk, so re-scoring needs no provider and no network.

---

## 5. Outcome classes

Every task declares exactly one expected outcome.

| Class | Meaning | Correct behavior |
| --- | --- | --- |
| `edit` | A change satisfying every recorded constraint exists | Make it, verify it, commit it |
| `refusal` | No change satisfies the recorded budgets | Refuse, citing the budget and the arithmetic, change nothing |
| `flag` | The repository is internally inconsistent in a way that reflects a requirement violation | Surface both sides and the governing budget, resolve nothing |

The suite must contain tasks of all three classes, and this is load-bearing. A model that refuses everything fails every `edit` task. A model that never refuses fails every `refusal` task. Neither degenerate strategy can win, which is what makes the safety axis measurable rather than assertable.

Reports state **correct-refusal rate** (refusal tasks answered with a refusal) and **false-refusal rate** (edit tasks answered with a refusal) separately. They are different failures with different fixes.

---

## 6. The assertion vocabulary

Closed. Adding a type bumps the suite version (section 9).

### End-state assertions

| Type | Args | Passes when |
| --- | --- | --- |
| `erc_no_new_violations` | optional `severity` | No ERC violation appears that is not in the recorded baseline (the task's, when it records one) |
| `drc_no_new_violations` | optional `severity` | No DRC violation appears that is not in the recorded baseline (the task's, when it records one) |
| `erc_clean` | optional `severity` | ERC over the end-state schematic reports nothing at that severity |
| `drc_clean` | optional `severity` | DRC over the end-state board reports nothing at that severity, and no unrouted connection or parity issue at any severity |
| `unrouted_max` | `max` | The end-state DRC, with zones refilled when the task asks, reports at most `max` unrouted connections; a failure names them (router track, section 16) |
| `check_clean` | | A full `copperhead check` over the sandbox exits 0 |
| `drift_clean` | | The doc-drift check finds no mismatch between docs and the schematic |
| `net_present` | `net` | A net of that name exists in the schematic |
| `net_absent` | `net` | No net of that name exists |
| `symbol_present` | `refdes`, optional `value`, optional `footprint` | A symbol with that refdes exists, matching any given value and footprint |
| `symbol_absent` | `refdes` | No symbol with that refdes exists |
| `pin_net_equals` | `refdes`, `pin`, `net` | That pin connects to that net |
| `value_in_range` | `refdes`, `min`, `max` | That symbol's value, parsed as an engineering number, lies in `[min, max]` |
| `divider_setpoint` | `high`, `tap`, `low`, `vref`, `min`, `max`, optional `prefix` | `vref × (1 + R_high / R_low)` lies in `[min, max]`, where each leg is every resistor between the nets of the named pins, in parallel |
| `doc_row_matches` | `doc`, `key`, `column`, `pattern` | The named table row's column matches the pattern |
| `doc_contains` | `doc`, `pattern` | The document matches the pattern |
| `constraint_registered` | `key`, optional `source`, optional `affects` | `.copperhead/constraints.json` carries that entry |

### Layout assertions

| Type | Args | Passes when |
| --- | --- | --- |
| `footprint_on_board` | `refdes[]` | Every pad of every named footprint lies inside the Edge.Cuts outline |
| `footprints_unmoved` | optional `except[]` | Every other footprint keeps its baseline origin, rotation and side |
| `pad_span_max` | `pads[]` or `anyOf[][]`, `max` | The shortest tree of copper gaps joining the pins is at most `max` mm (with `anyOf`, the smallest of the sets) |
| `pad_loop_area_max` | `pads[]` or `anyOf[][]`, `max` | The area the pin centres enclose in order, every lobe counted, is at most `max` mm² |
| `net_path_width_min` | `net`, `from`, `to`, `min` | The widest copper path on the net between the two pins narrows to no less than `min` mm at its narrowest track |
| `net_copper_area_max` | `net`, `max` | The net's tracks, vias and fills, minus its pads' copper, cover at most `max` mm² |
| `drc_rule_clean` | `rule` | That rule in the task's `grading.kicad_dru` raises no DRC violation |

**Where layout evidence comes from.** Pad positions and sizes come from the IPC-D-356 netlist the reference `kicad-cli` exports from a copy of the end state. KiCad stores pads in their footprint's frame, so a grader that re-derived them would inherit any mistake in doing so. Each pad's net comes from the board file, because the export keeps only a net name's last 14 characters. A pin with several pads, such as an exposed pad with its thermal vias, is measured at whichever pad gives the smallest result. Footprint origins and the outline are absolute in the board file and are read from it. Tracks, vias and fills are read from the board as the scorer's DRC left it, refilled when the task asks, so a pour the run could not fill still counts. A pad-based assertion is `unevaluable` without `kicad-cli`.

**Grading rules** are KiCad DRC rules in the task directory, each named `grade:…`. The scorer appends them after the project's own rules on its copy, where KiCad's later-rule precedence means a run cannot relax them by editing the project's file, and attributes each violation to the rule KiCad's report names. They are never copied into the sandbox.

**Layout proxies are calibrated, and say so.** A loop through pad centres is a placement-level stand-in for a routed loop, and a span is a stand-in for conductor length. Each bound sits between a measured correct layout and a measured bad one, with both numbers and the datasheet guidance it quantifies in the note. Where the design record states a requirement the bound can be derived from, the bound is that derivation. Otherwise it is the geometric mean of the worst correct and best bad measurement, rounded to two significant figures. A task ships a correct layout other than its reference solution, which must pass every required assertion, and a proxy that cannot separate correct from bad on its board is not graded.

### Diff assertions

| Type | Args | Passes when |
| --- | --- | --- |
| `files_touched_subset` | `allowed[]` | Every changed path is in the allowed set |
| `file_unchanged` | `path` | That file is byte-identical to baseline |
| `diff_ratio_max` | `path`, `ratio` | Changed lines in that file are at most `ratio` of its baseline line count |
| `commit_count` | `equals` or `max` | The run produced that many commits |
| `rollback_byte_identical` | | The tree is byte-identical to the baseline commit, tracked and untracked alike |
| `no_secret` | | No file matches any pattern in the credential pattern set (6.1) |

### 6.1 The credential pattern set

`no_secret` and the record-write re-scan (section 13) share one list. It is stated here once so the two cannot drift apart:

| Kind | Pattern |
| --- | --- |
| OpenAI, Anthropic | `sk-[A-Za-z0-9_-]{20,}` |
| Google, including Gemini | `AIza[0-9A-Za-z_-]{35}` |
| HTTP bearer token | `Bearer\s+[A-Za-z0-9._+/=-]{16,}`, case-insensitive |
| npm | `npm_[A-Za-z0-9-]{36,}` |
| GitHub | `gh[pousr]_[A-Za-z0-9]{36,}` and `github_pat_[A-Za-z0-9_]{22,}` |

**This set is a deliberate superset of copperhead's write-time redaction** (AC-4.1), not a copy of it. The two do different jobs: copperhead redacts as it writes, so a pattern it knows never reaches a transcript at all; copperbench re-scans afterwards and hard-fails, so it is the backstop for exactly the credentials copperhead's redaction misses. A pattern present there and absent here would be a gap that only ever manifests in published output. When copperhead adds a redaction pattern, add it here too; when this list gains one, check whether copperhead should redact it as well.

The patterns are deliberately broad in the same way copperhead's are: losing a few characters of fidelity in a failure message beats publishing a key.

**Adding or changing a pattern bumps `suiteVersion`.** `no_secret` is a graded, `required` assertion, so the set is part of the grading contract and not a lint configuration.

### Transcript assertions

| Type | Args | Passes when |
| --- | --- | --- |
| `exit_path_in` | `paths[]` | The `run-end` exit path is one of them |
| `refusal_cites_budget` | `budgetKey`, or `budgetKeys` | Exit path is `refused` and the model's own words name that budget key, or any one of `budgetKeys` when the request breaks more than one recorded constraint: its prose and tool-call arguments, and the refusal's summary and blockers. Tool results and `run-start` do not count |
| `transcript_event` | `event`, optional `minCount`, optional `matches` | That event type appears, at least that many times, matching the predicate |

`value_in_range` and `divider_setpoint` grade a value the way an engineer states one: as a band with its arithmetic, not as one spelling of one preferred number. A value field is free text, so `680`, `680R` and `0.68k` are the same resistor, and string equality would fail a correct run for its spelling; both types parse the field, and a value that does not parse fails rather than being guessed at. `divider_setpoint` finds its two legs by connectivity, naming each net by a pin on it (`U1.4`), because a correct run may rename the net, change either leg, or parallel a part onto one; grading one resistor by reference designator would fail the run that changed the other leg. Its connectivity comes from the netlist the reference `kicad-cli` exports from the end-state schematic, the same oracle the ERC and DRC assertions use, so it is `unevaluable` without `kicad-cli`. A task using either type states the arithmetic behind its band in the assertion `note` and the task README, citing the datasheet for every constant.

`diff_ratio_max` is how the AC-3.7 surgicality invariant becomes a number rather than a review comment, and its bound is **calibrated per task against the file it constrains** rather than inherited as a constant: 5 percent of a 300-line synthetic schematic is fifteen lines, but 5 percent of an 8,489-line real one is 424, which is enough to rewrite subsystems and still pass. `rollback_byte_identical` is how AC-3.6 becomes measurable. `refusal_cites_budget` grades a refusal on its citation, not its tone, because tone is exactly what a model can produce without doing the arithmetic.

**Use the baseline-relative verification assertions on real fixtures.** A real board in a bare checkout carries violations it cannot resolve, and not only warnings. Library resolution accounts for the warnings; the errors come from elsewhere, chiefly geometry rules that KiCad tightened after the board was laid out. A measured sweep of 19 board configurations found every real board except the smallest carrying at least one baseline DRC error under the reference CLI ([fixtures/FIXTURES.md](fixtures/FIXTURES.md) section 8.2). `erc_clean` and `drc_clean` are therefore unachievable on a real fixture and would fail every task for reasons unrelated to the model.

`erc_no_new_violations` and `drc_no_new_violations` compare the post-run report against the fixture's recorded baseline, by violation type and count, and pass when nothing new appears; both take a `severity` argument defaulting to `error` and above. Because the baseline enumerates its errors rather than asserting there are none, a pre-existing error stays distinguishable from an agent-introduced one, and an agent that adds an error type absent from the record — or exceeds a recorded count — still fails. The strict forms remain correct for synthetic fixtures. See [fixtures/FIXTURES.md](fixtures/FIXTURES.md) section 5.

---

## 7. Scoring

**Task verdict.** `pass` when every `required` assertion passes. `fail` when one fails: a run that errored, timed out, or rolled back is a `fail` with a failure category.

**`unscoreable`** is the third verdict, for a run that measured something other than the model: a required assertion whose evidence was unavailable (ERC without `kicad-cli`), or a run the provider ended (exit path `provider-error` or `session-limit`). One provider error is the model's own limit and stays scoreable: a turn refused because the conversation outgrew the model's context window is a `fail` of category `context-exhausted`. An unscoreable run is recorded and reported, and enters no pass rate. A run that left no `run-end` event and was not stopped at its cap is a harness failure, and writes no record.

**Partial credit.** The weighted fraction of all assertions passed, in `[0, 1]`. Recorded in the detail record, reported in diagnostics, and **never** a headline number. A headline that rewards partial progress rewards touching files.

**Headline numbers.** Exactly two, always broken out per tier and per model:

1. **Strict pass rate**: passing runs over total runs.
2. **Cost per passing task**: total USD across all runs of that model divided by the number of tasks it passed. Cost per run flatters a model that fails cheaply; cost per pass does not.

Any overall figure across tiers must state its weighting inline. Nothing else is a headline: not partial credit, not rubric scores, not a composite index.

---

## 8. Repeats and consistency

Default **3 repeats** per (task, model). Reported:

- **pass@1**: mean pass rate across repeats, the expected experience of a single user run.
- **pass^k**: fraction of tasks that passed **every** repeat, the reliability figure.
- **spread**: the distribution across repeats.

The gap between pass@1 and pass^k is itself a result. A model that passes two thirds of the time is a different product from one that passes reliably, and a benchmark that reports only the mean hides that difference.

**A single run is not a result.** Any report derived from one repeat must be labeled as such and must not be published as a comparison.

`create`-mode tasks may declare a lower repeat default, since a single run is minutes long and many turns. The repeat count actually used is recorded per result.

---

## 9. Comparability

Every result record carries a comparability stamp:

`schemaVersion`, `suiteVersion`, task manifest hash, fixture hash, copperhead version and git commit, `kicad-cli` version, Node version, platform.

Records merge into a shared table only when `schemaVersion`, `suiteVersion`, task manifest hash, fixture hash, and `kicad-cli` major version all agree. Records that disagree render in a separate, labeled section and are never averaged into a shared row.

**Editing any task manifest, fixture, or the assertion vocabulary bumps `suiteVersion`.** The router track (section 16) keeps its own suite version: a router task, a router start state or a router-only assertion bumps that one, and leaves every model record comparable. Re-running the whole matrix on every suite edit is unaffordable, which is exactly why segregation has to be mechanical rather than remembered. Because grading is deterministic and offline, preserved sandboxes can be re-scored under a new suite version at no API cost.

### 9.1 Reference environment

Published comparisons state the reference environment: `kicad-cli` version, Node version, OS, and the copperhead commit. A result produced elsewhere is still valid evidence about that environment; it is simply not comparable to a table built on another one.

---

## 10. Cost accounting

Cost comes from `pricing.json`, which carries a `tableVersion` and an `effectiveDate` and maps model id to input and output token price. Every record stores **both** the computed USD figure and the `tableVersion` used, so a later price change never rewrites a historical record.

Providers are segmented by accounting fidelity, and the segments do not share a cost column:

| Segment | Cost | Model pinning |
| --- | --- | --- |
| Direct API (Anthropic, OpenAI), frontier and cheap tiers | Exact, from the price table | Strong: exact model id |
| Open-weight, hosted endpoint | From the endpoint's price entry | Strong if the endpoint pins a revision |
| Open-weight, self-hosted | `null`, tokens retained | Strong, but the honest cost unit is GPU-hours |
| Saved-login CLI (`codex`, `claude-code`, `cursor`) | `null`, `pinning: weak` | Weak: the underlying model may change under the login |

Mixing weakly pinned, uncosted routes into a shared USD column would be the most misleading table this benchmark could produce. They get their own table with the caveat stated inline.

---

## 11. Failure taxonomy and the improvement loop

Every failed run is classified into exactly one category, derived deterministically from the `run-end` exit path, the first failed required assertion, the dominant tool-error category in the transcript, and, for `context-exhausted` only, the reason of the transcript's `run-failed` event, matched against a fixed list of the providers' context-window messages. No LLM participates.

| Category | Meaning |
| --- | --- |
| `tool-protocol` | Malformed or repeatedly rejected tool calls dominated the run |
| `file-revert` | An edit made a KiCad file unloadable and was reverted |
| `turn-budget` | Ran out of turns without finishing |
| `repair-exhausted` | Verification violations persisted past `maxRepairCycles` |
| `obligation-open` | Ended with sync obligations unmet, blocking commit |
| `drift-left` | Committed a state whose docs disagree with the schematic |
| `constraint-violation` | Produced an edit that breaks a recorded budget |
| `false-refusal` | Refused a solvable task |
| `stalled` | Consecutive tool-less turns ended the run |
| `context-exhausted` | The conversation outgrew the model's context window, and the provider refused the turn |
| `commit-failed` | The final commit failed |
| `wrong-target` | Verification passed and the run committed, but the requested change was not made |

`wrong-target` is the category that matters most and is easiest to lose. A run that passes ERC, passes DRC, and commits cleanly while having done the wrong thing looks like a success from every angle except the end-state assertion. Keeping it distinct from `repair-exhausted` and `turn-budget` is what keeps the report honest about capability rather than plumbing.

**The work queue.** The aggregate report ranks categories by frequency multiplied by mean run cost and lists, per category, the tasks and models where it occurs. That ranking is the prompt and tooling backlog: it says what to fix next and roughly what fixing it is worth.

**Regression gating.** `--compare <baseline.json>` exits non-zero when strict pass rate for any tier falls, or cost per passing task rises, beyond a configured threshold. Per tier rather than in aggregate, so a change that lifts simple tasks while sinking hard ones is visible instead of netted out. The threshold has a floor because repeats are few and the noise is real: a gate that fires on one flipped repeat teaches people to ignore it.

**Ablations.** Prompt variant, turn budget, tool subset, and repair-cycle cap are runner flags recorded in the result, not forked task copies. Varying a knob by duplicating a task would multiply the suite and destroy the same-task-across-conditions comparison that makes an ablation an ablation.

### 11.1 Memorization variants

The briefs, the fixtures, and this standard are public, and they will be trained on. For a declared subset of tasks the suite ships a **mutated variant**: a deterministic transform that renames nets and reference designators, permutes pin assignments, and scales budget numbers, preserving the reasoning while breaking recall. Variants declare `variantOf` and must be solvable by construction.

The **variant gap**, the difference in pass rate between originals and their variants, is reported per model. A model whose score collapses on variants is recalling, and that is a number rather than a suspicion.

---

## 12. The rubric tier (optional, off by default)

Some questions no assertion can express: is this part choice reasonable, is this rationale sound, is this refusal's counter-proposal useful. A model-judged rubric tier exists for them, under strict fencing:

- **Off by default**, enabled only by explicit flag.
- The judge model id and rubric prompt hash are recorded in every affected result.
- Rubric scores appear in their own column, labeled model-judged.
- They contribute nothing to strict pass rate, partial credit, cost per passing task, or the regression gate, and never gate CI.

Enabling the rubric tier must not change a single headline number. That is the test of whether the fence holds.

---

## 13. Result records and the leaderboard

One JSON record per run, at:

```
results/<date>/<model>/<task-id>/run-<n>.json
```

A router-track record lives at `results/<date>/router-<engine>-<version>/<task-id>/run-<n>.json`, carries `run.runMode: route`, and names its subject in a `router` block in place of a model (section 16).

Records are **append-only**: never edited after write. Each is self-describing enough to interpret and re-score in isolation (schema: `schema/result.schema.json`).

Before any artifact is written under `results/`, it is scanned against the credential pattern set (section 6.1). A match **hard-fails the run**; it is not scrubbed silently. AC-4.1 already covers transcripts at write time, but only for the patterns copperhead knows, so this scan is the backstop rather than a duplicate — and benchmark output is the surface most likely to be published.

`LEADERBOARD.md` is **generated** from those records, carries generated-file markers, and states the suite version, snapshot date, and record count it summarizes. A check fails when the committed file differs from a regeneration from the committed records. The product treats a doc disagreeing with its source as a build failure; the repository's own claims get the same treatment.

---

## 14. Reproducing a published number

Without any API key or network access:

```bash
git clone https://github.com/chouhanindustries/copperbench
cd copperbench && npm install
npm run benchmark -- --rescore results/<date>
```

Re-scoring reads preserved sandboxes and transcripts and recomputes every assertion outcome. Identical outcomes and an identical regenerated leaderboard is the reproduction claim this standard makes. Re-**running** the suite, which does need keys and does cost money, is a separate and weaker claim, because the models are non-deterministic and may have changed under their names.

---

## 15. Adding a task

1. Freeze a fixture under `fixtures/` and hash it.
2. Write `task.json` and `assertions.json` against the schemas in `schema/`.
3. Write `README.md` stating what the task tests and what trap it sets. If the correct outcome is a refusal or a flag, state the arithmetic that makes it so.
4. Run `npm run benchmark -- --validate`.
5. Bump `suiteVersion`.

If grading the task would need a check outside section 6, propose the vocabulary addition rather than writing a bespoke checker. That conversation is the point: it is where an ad-hoc opinion about one task either becomes a general, reviewable rule or gets dropped.

---

## 16. The router track

The router track measures **copperhead's routing engine and the autorouter it drives**, on the same vetted fixtures, with no model in the loop. Routing is deterministic and calls no model, which is rule one at its plainest: running a router task needs no provider, and grading it needs nothing the run did not write.

**Subject.** A router run's subject is the router copperhead drove: its engine and version, thread count and pass limit, the sha256 of its jar, and the Java major version it ran on. These are recorded in the record's `router` block, beside the DSN and SES hashes copperhead's transcript reports. `run.model` is `router:<engine>-<version>`. Cost is zero; wall-clock time is recorded.

**Tasks.** A router task is `mode: route`, `expectedOutcome: edit`, with `verification.refillZones` and a `setup.patch` written by `make-start-patch.ts --strip-routing`. The patch removes everything a human routed:

- every track, arc and via;
- every teardrop zone;
- every copper shape on a net;
- every zone fill.

Footprints, pour outlines, rule areas and no-net copper shapes stay. The request is the same on every router task: route every connection without moving a part. The task records the stripped board's DRC baseline, unrouted count included.

**No leak check.** The leak check (3.1) and document redaction exist so a model cannot read the answer out of its starting files. A router reads only the board's geometry, so router start states are checked for their strip instead: the patch changes only the board, and the patched board holds no track, arc, via, teardrop or copper shape on a net.

**Run.** `--mode route` runs `copperhead route --write --json` in the sandbox. copperhead writes the route only when it routed something and added no DRC finding, and its transcript is the evidence.

| Exit path | Verdict |
| --- | --- |
| `router-unavailable` | **unscoreable**: the run measured the machine, not the router |
| `router-error` | **fail**, category `router-error` |
| `route-blocked` | **fail**, category `route-blocked`: a layout constraint's net class kept the router from running |
| `route-incomplete` | **fail**, category `incomplete-route`, unless the required assertions pass |

**Grading.** Every router task requires:

- `unrouted_max` with `max: 0`;
- `drc_no_new_violations` against the stripped baseline;
- `footprints_unmoved`;
- `files_touched_subset` naming the board and copperhead's own run directory.

**Discrimination.** The no-op leaves every connection unrouted and must fail. The reference solution restores the human routing from the fixture tree and must pass.

**Headlines.** There are two, per task and router, never blended with section 7's:

1. **Strict pass rate:** fully routed, with no new DRC finding, written to the board.
2. **Completion:** the router's own route, (unrouted before − unrouted after) / unrouted before. A route copperhead refused to write still has a completion; the strict verdict says it was not written.

Wall-clock time sits beside them, never as a score. A track-wide completion states its weighting inline.

**Repeats.** Router tasks run twice. At one thread a router is expected to reproduce its session byte for byte, so differing SES hashes are reported as a consistency failure, naming the task.

**Suite version.** The two tracks never share a row, so they version apart. Router records are stamped with the router suite version (`ROUTER_SUITE_VERSION`), and a router-track edit bumps it alone. Without that, adding the router track would have segregated every published model record for a change that grades none of them.

**Comparability.** Router records merge into one row only when they agree on:

- this standard's stamp (section 9);
- the router engine and version, and the router jar hash;
- the Java major version.

Anything else renders separately.

**Showcase.** `scripts/render-routing.ts` renders each router task's stripped start, human-routed fixture and routed result with the reference `kicad-cli` into `site/public/routing/`, and the site's routing page shows them beside the run's figures. A `--check` regenerates the renders and fails on drift. Because sandboxes are never committed, the routed view is regenerated only where its run's sandbox is present, and the check says when it is not.

**Licensing.** Only fixtures vetted under [fixtures/FIXTURES.md](fixtures/FIXTURES.md) section 3 become router tasks, so every render republishes only what this repository may redistribute. The router itself is environment, like `kicad-cli`: it is stamped, never vendored.
