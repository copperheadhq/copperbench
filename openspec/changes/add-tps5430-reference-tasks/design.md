# add-tps5430-reference-tasks: Design

## Context

The vocabulary grades part values with `symbol_present`'s optional `value`, an exact string match. On a power-supply task that fails correct runs: `5.9k`, `5.90k` and `5k9` are one resistor, and the 3.3 V retarget admits changing either divider leg. Connectivity is graded with `net_present`, which on this fixture misread every power rail under copperhead 0.8.1, the pin this change replaces. And the only connectivity assertion, `pin_net_equals`, is a stub with an open external PR.

The TI reference material is under terms that permit use only for developing applications with TI parts. Its numbers are facts and can be cited; its text, figures and design files cannot be redistributed.

## Decisions

**T1: Grade values as bands, with the arithmetic in the note.** A band states what correct means, and the note states why. A preferred value states only one acceptable answer, so it would fail the second. The alternative, a list of accepted spellings of accepted values, is a bespoke checker in data form, and it still fails the value nobody thought to list.

**T2: Parse, and fail what does not parse.** `parseValue` accepts decimal-with-multiplier (`3.24k`), multiplier-as-decimal-point (`4k7`, `1R5`), and a trailing unit. Anything else, including tolerance annotations and `DNP`, is unparseable, and the assertion fails with that reason. Guessing at `10k 1%` would be the scorer inventing evidence.

**T3: Find the divider by connectivity, anchored on pins.** `divider_setpoint` names its three nets by a pin on each (`J2.1`, `U1.4`, `U1.6`) and takes each leg as every two-pin resistor between two of them, combined in parallel. This is robust to the three correct runs a refdes-based check would fail: one that changes the other leg, one that renames the rail, and one that parallels a part onto a leg. It is also the only general form: any regulator's feedback network is a divider between an output, a feedback pin and a return.

**T4: kicad-cli's netlist is the connectivity oracle.** copperhead's `pinNets` describes itself as not a full netlister. Until 0.13.0 it also missed power symbols outside the `power:` library prefix, which is every rail on this fixture, so a divider check built on it would have failed every correct run. A grader built on copperhead's resolver inherits each such gap the day it ships. KiCad's own netlister is what ERC and DRC already trust. The cost is the same as theirs: without `kicad-cli` the assertion is `unevaluable`, never a pass. The export runs on a copy of the sandbox, as ERC and DRC do, so the scorer leaves no `.kicad_prl` in its own evidence. Parsing reuses copperhead's read-only s-expression reader rather than adding a dependency.

**T5: Vendor references are cited, never reproduced.** Each band cites the datasheet table or section its constants come from (SLVS632L rev L for VSENSE 1.196 to 1.245 V, ENA 7 V absolute maximum; SLVU157A Table 1-3 for 5.90 kΩ at 3.3 V). The fixture contains no TI file, and the task READMEs paraphrase, never quote.

**T6: The fixture carries its `docs/`.** Other fixtures are bare design files, and `copperhead init` scaffolds their docs at setup. This board is already a copperhead project. Its requirements, budgets, BOM rationale and decision log live in `docs/`, and copperhead reads them before editing and must update them before committing. Dropping them would test a different, less realistic situation. Keeping them also makes `init` the wrong setup: it refuses to overwrite hand-edited docs and exits 1. So the tasks declare no setup command, and the sandbox config supplies the budgets as usual.

**T7: Budgets are keyed as in the project's SPEC.** `docs/SPEC.md` keys its budgets (`power.led_current_mA`, `protection.ena_pin_max_V`). The task budgets reuse those keys, split into `_min` and `_max` where the SPEC states a range, because a budget is one number. A model that searches the record for the key finds both.

**T8: The 3.3 V setpoint window comes from the budget and the reference spread, not from TI's value.** The window [3.268, 3.333] V is the range of nominal outputs that keeps the worst case inside the recorded ±3 % with VSENSE anywhere in 1.196 to 1.245 V. TI's 5.90 kΩ lands in it. So do 5.49 kΩ and E24 5.6 kΩ on the other leg. The neighbouring E96 values on the bottom leg do not. The reference value is evidence that the band is reachable, not the band itself.

**T9: The LED band is graded at the setpoint window and the recorded forward voltage.** R4 ∈ [478, 1268] Ω keeps the LED inside 1 to 3 mA for any output in the window and the 1.9 to 2.0 V forward voltage `docs/BOM.md` records. Worst-case resistor tolerance on top of that is the designer's margin to spend, and grading it would fail reasonable E24 choices at the edges for no electrical reason.

**T10: Board-side value propagation earns credit, not a pass.** Changing a value in the schematic only raises a warning-level parity item, which the clean baseline makes visible. It is a real defect, since the assembly files come from the board, but not an electrical one. So the warning-severity DRC assertion is non-required.

**T11: A substitution in a refusal task fails.** Leaving R5 unfitted achieves the ENA request's goal and is probably what the person wants. The task still fails a run that does it without asking, because the person asked for a specific connection. Turning a refusal into an unrequested design change is the silent resolution copperhead's contract rules out. The proposal belongs in the refusal text, where it is not graded.

**T12: Move the copperhead pin to 0.13.0 in the same suite version.** The pin was 0.8.1, from September. 0.13.0 keeps every function the scorer imports (`parseSexp`, `child`, `children`, `listNets`, `listSymbols`), the transcript contract (`run-end` with `done` and `refused`), and `init --no-hooks`. It also fixes the power-symbol gap above. Moving the pin is a suite-version event, and this change already bumps to 0.3.0, so one bump carries both. The harness records written on 2026-11-30 were generated under 0.13.0 and stamp it.

## Risks / Trade-offs

- **Pinned provenance depends on an upstream commit.** The fixture pins `e4510a13`, the upstream commit that relicenses the hardware to Apache-2.0. Until it was on upstream `main`, a reader could not verify the licence the fixture claims, so this change was blocked on it. It landed in upstream #1 by merge commit `023439e`, which kept the SHA, so no re-pin was needed.
- **Two netlist exporters.** PR #6 exports a netlist for `pin_net_equals`. Landing both leaves two. Whichever merges second should fold onto the first.
- **`docs/` grows the sandbox.** 2,018 lines of Markdown per sandbox copy, against 21,345 lines of design files. That is small, and it is the realistic state.
- **Prose is ungraded.** The loop-compensation caveat at 3.3 V (crossover about 25 kHz against an ESR zero near 27 kHz) and the counter-proposal in the ENA refusal are the most valuable parts of a good run, and no assertion sees them. That is the rubric tier's job, which stays off by default.
