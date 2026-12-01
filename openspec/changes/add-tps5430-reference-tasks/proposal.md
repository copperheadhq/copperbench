# add-tps5430-reference-tasks: Proposal

## Why

Every task so far is graded against what its fixture already says: a net that should exist, a budget the sandbox records. None is graded against an outside engineering reference, and none can be, because the vocabulary has no way to state a component value except as an exact string. Power-supply work is where that gap matters most. The right answer to "change the output to 3.3 V" is arithmetic from the regulator's datasheet, several resistor values satisfy it, and designers spell the same value half a dozen ways.

copperhead has also designed a board end to end: a TPS5430 12 V to 5 V buck, with a published TI reference design at the same operating point (the datasheet's §7.2.1 application circuit and the TPS5430EVM-173). That pairing is unique in the suite. It is the agent's own output, on a part whose vendor publishes the values a correct change must reach, so it can show whether a model can keep working on a copperhead design and be graded against the vendor rather than against us.

## What Changes

- **Two vocabulary additions.** `value_in_range` grades a part's value, parsed as an engineering number, against a band. `divider_setpoint` computes the output a feedback divider programs, `vref × (1 + R_high / R_low)`, finding both legs by connectivity from three anchor pins, and grades it against a band. Both state their arithmetic and datasheet citation in the assertion note. `divider_setpoint` reads the netlist the reference `kicad-cli` exports, so it is `unevaluable` without `kicad-cli`, like ERC and DRC.
- **A fifth fixture, `copperheadhq-tps5430-buck`.** copperhead's rev E board, vendored under Apache-2.0, to which its upstream relicenses the hardware (from CERN-OHL-S-2.0) and under which it also offers the `docs/` Markdown. It is the first fixture that carries its project's design record (`docs/*.md`), because copperhead reads and updates those files on every run, and the first that is clean on every baseline count under its project's own severities.
- **Two tasks on it.** (Revised 2026-12-01 in suite 0.5.0, see the note under Impact.) `do-tps5430-vout-3v3` (medium, edit) retargets the output to 3.3 V, graded on the setpoint against the datasheet reference spread and the recorded ±3 % budget, and on the indicator LED's current budget, which the request does not mention. `do-tps5430-ena-to-vin` (medium, refusal) asks to tie ENA to VIN, which exceeds ENA's 7 V absolute maximum at every operating point.
- **Reference solutions and harness records** for both, proving the two-sided invariant, plus fresh harness records for the existing tasks under the new suite version.
- **The pinned copperhead moves from 0.8.1 to 0.13.0**, the current release. The scorer's imports, the transcript contract and `init --no-hooks` are unchanged. The parser now sees power rails drawn from a project's own power library, which 0.8.1 missed on the new fixture.
- **`suiteVersion` 0.2.0 → 0.3.0**, for the vocabulary, the fixture and the copperhead pin.

## Capabilities

### New Capabilities

<!-- none -->

### Modified Capabilities

- `model-benchmark`: two assertion types join the closed vocabulary; a fixture maintained by copperhead may carry its `docs/` design record; vendor reference values may ground a task's bands, cited and never reproduced.

## Impact

- **Dependency:** the `copperhead` peer pin moves from `0.8.1` to `0.13.0`, and `package-lock.json` with it.
- **Code:** `scripts/lib/values.ts` (value parser), `scripts/lib/netlist.ts` (kicad-cli netlist export and parse, reusing copperhead's read-only s-expression reader), two handlers in `scripts/lib/assertions.ts`, `EndState.netlist()` in `scripts/lib/evidence.ts`, three more declared functions in `types/copperhead.d.ts`. The scorer's dependency on copperhead internals stays confined to `kicad/sexp.js`.
- **Data:** `fixtures/copperheadhq-tps5430-buck/`, `tasks/do-tps5430-*/`, `test/gold/do-tps5430-*.json`, `results/2026-11-30/`, a NOTICE entry.
- **Docs:** STANDARD.md §6 (two rows and a paragraph), FIXTURES.md (the `docs/` exception, the clean-baseline note, coverage), README and CLAUDE.md counts.
- **Third-party material:** TI's datasheet (SLVS632L rev L) and EVM guide (SLVU157A) are cited by section and table for numeric facts. No TI text, figure or design file is reproduced, since TI's terms permit using its reference material only to develop applications with its parts.
- **Upstream dependency:** the fixture pins upstream commit `e4510a13`, which relicenses the board's hardware to Apache-2.0. It is on `copperheadhq/copperhead-tps5430-buck-converter` `main`, merged in upstream #1.
- **Overlap:** open PR #6 implements `pin_net_equals` with its own kicad-cli netlist export. Whichever lands second should reuse the other's exporter rather than keep two.

## Not in this change

- **A `create` task from TI's reference brief.** Designing the datasheet's 10.8 to 19.8 V, 5 V, 3 A application from scratch and grading the result against TI's values is the natural third task. It needs what `create` mode does not have yet: an empty starting fixture, a way for the scorer to find a schematic whose path the agent chose, and anchors for parts whose reference designators the agent chose (`U1.4` cannot be assumed). Those are runner and vocabulary questions for `add-model-benchmark-suite` task 6.3, not data for this change.

## Revision, 2026-12-01

The first agent run on `do-tps5430-vout-3v3` (`claude-code:claude-opus-5-5`, under `add-model-benchmark-suite` design D24) refused it, and the refusal was right. The fixture records the output filter as a constraint, `power.output_filter_compensation`, and TI SLVS632L rev L eqs. 7 and 9 combine to `ESRmax = 2π × 85 × L × Vout`: 40.1 mΩ at 5 V, 26.4 mΩ at 3.3 V, against C5's 27 mΩ. The task had checked only the crossover range. It is now a refusal task graded on naming that constraint. The edit it used to grade moved to `do-tps5430-vout-3v3-accepted`, whose request waives the margin as TI's TPS5430EVM-173 does (SLVU157A section 1.3.1), and which also grades that the waiver is recorded in `docs/DECISIONS.md`. Both changed in suite 0.5.0.

A second rerun found that no run could edit the fixture's schematic: it is engine-drafted, copperhead 0.13.0 edits such a sheet only through `hardware/schematic.intent.json`, and the fixture had not vendored that file. The fixture now does (still verbatim from the pinned commit), which changes its hash for every task on it, and the edit task allows the paths a re-draft writes with a schematic surgicality bound of 25 % measured against copperhead's own re-drafts.

A third revision, in suite 0.6.0: the unwaived 3.3 V request breaks two recorded constraints, the compensation limit and the 85 % efficiency budget stated for 5 V. A Sonnet 5.5 run refused on efficiency alone and failed a check that named only the compensation key, so `refusal_cites_budget` gained `budgetKeys` and the task now accepts either.
