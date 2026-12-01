# add-tps5430-reference-tasks: Tasks

## 1. Vocabulary

- [x] 1.1 Add `scripts/lib/values.ts`: engineering-value parser and formatter, failing what does not parse
- [x] 1.2 Add `scripts/lib/netlist.ts`: kicad-cli `kicadsexpr` netlist export on a copy of the sandbox, parsed with copperhead's read-only s-expression reader; `EndState.netlist()` caches it
- [x] 1.3 Implement `value_in_range` and `divider_setpoint` in the handler registry, `unevaluable` without kicad-cli for the latter
- [x] 1.4 Add both types to `schema/assertions.schema.json` and STANDARD.md §6, with the paragraph on bands, parsing and connectivity
- [x] 1.5 Test the parser, the divider's traps (other leg, parallel part, spelling, near-miss E96 values, empty leg, unanchored pin) and the unevaluable rule (`test/values.test.ts`)
- [x] 1.6 Move the `copperhead` peer pin from 0.8.1 to 0.13.0; confirm the scorer's imports, `init --no-hooks` and the transcript contract are unchanged, and that every task's gold still passes and noop still fails under it

## 2. Fixture

- [x] 2.1 Vendor `copperheadhq-tps5430-buck` from upstream rev E: five design files and nine `docs/*.md`, no symbol libraries (CC-BY-SA KiCad library excerpts), no renders, 3D or fab outputs
- [x] 2.2 Record the baseline under kicad-cli 10.0.6: ERC 0/0, DRC 0/0, unconnected 0, parity 0
- [x] 2.3 Write `fixture.json`, README (attribution, why this board, the clean-baseline reasons, parser notes), LICENSE verbatim, NOTICE entry
- [x] 2.4 Amend FIXTURES.md: the `docs/` exception for copperhead-maintained projects, the clean-baseline note in 5.3, coverage in section 8
- [x] 2.5 Land upstream commit `e4510a13` (hardware relicensed from CERN-OHL-S-2.0 to Apache-2.0, `docs/` Markdown also offered under Apache-2.0) on `copperheadhq/copperhead-tps5430-buck-converter` `main`, and confirm the pinned SHA is reachable there: merged in upstream #1 by merge commit `023439e`, SHA unchanged

## 3. Tasks

- [x] 3.1 `do-tps5430-vout-3v3`: manifest, assertions with arithmetic in every band's note, README
- [x] 3.2 `do-tps5430-ena-to-vin`: manifest, assertions, README
- [x] 3.3 Reference solutions in `test/gold/`; gold passes both at 100 %, noop fails both
- [x] 3.4 Bump `suiteVersion` to 0.3.0, write harness records for all four tasks under it, re-score with zero drift
- [x] 3.5 Full offline suite, typecheck, markdown lint, validation and site build green

## 4. Follow-ups, not in this change

- [ ] 4.1 Reconcile with PR #6: one kicad-cli netlist exporter shared by `pin_net_equals` and `divider_setpoint`
- [ ] 4.2 `create-tps5430-buck` from the datasheet's §7.2.1 operating point, once `create` mode can start from an empty fixture and anchor parts the agent named (under `add-model-benchmark-suite` 6.3)
- [x] 4.3 First agent runs on both tasks once `--mode agent` lands. The first, 2026-12-01, refused `do-tps5430-vout-3v3` with correct arithmetic (see the proposal's revision note)
- [x] 4.4 Split `do-tps5430-vout-3v3` into a refusal task and `do-tps5430-vout-3v3-accepted`, the edit with the compensation margin waived, with READMEs, reference solutions and harness records under suite 0.5.0
