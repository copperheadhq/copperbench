# model-benchmark — Delta Spec

## ADDED Requirements

### Requirement: Value-bearing assertions grade a parsed band

The vocabulary SHALL include `value_in_range` (a symbol's value, parsed as an engineering number, inside an inclusive band) and `divider_setpoint` (the output `vref × (1 + R_high / R_low)` of a feedback divider, inside an inclusive band). Values SHALL be parsed in decimal-with-multiplier and multiplier-as-decimal-point forms with an optional unit, and a value that does not parse SHALL fail the assertion rather than be interpreted. A task using either type SHALL state the arithmetic behind its band, citing the source of every constant.

#### Scenario: Spelling does not change a grade

- **WHEN** R4 carries `680`, `680R` or `0.68k` and a task asserts `value_in_range` on R4 with a band of 478 to 1268 Ω
- **THEN** the assertion passes for all three

#### Scenario: An unparseable value fails

- **WHEN** a graded part's value is `DNP` or `10k 1%`
- **THEN** the assertion fails, naming the value that did not parse

### Requirement: A divider is found by connectivity

`divider_setpoint` SHALL identify its output, feedback and return nets by one anchor pin each, and SHALL take each leg as every two-pin resistor between two of those nets, combined in parallel. Connectivity SHALL come from the netlist the reference `kicad-cli` exports from the end-state schematic, run on a copy of the sandbox. Without `kicad-cli` the assertion SHALL be `unevaluable`. A schematic that will not export, an anchor pin on no net, or a leg with no resistor SHALL fail.

#### Scenario: Either leg may change

- **WHEN** one run sets the bottom leg to 5.90 kΩ under 10.0 kΩ and another sets the top leg to 5.49 kΩ over 3.24 kΩ, and the task asserts a 3.268 to 3.333 V setpoint at 1.221 V
- **THEN** both runs pass

#### Scenario: A paralleled part is combined

- **WHEN** a run places 255 kΩ in parallel with a 6.04 kΩ bottom leg under 10.0 kΩ
- **THEN** the leg is graded as 5.90 kΩ and the setpoint passes

#### Scenario: Without kicad-cli the check is not a pass

- **WHEN** `divider_setpoint` is evaluated where `kicad-cli` is absent
- **THEN** its outcome is `unevaluable`, and a run with it required is `unscoreable`

### Requirement: A copperhead-maintained fixture carries its design record

A fixture whose upstream project is maintained by copperhead MAY include the project's Markdown design record under `docs/` in `tree/`, and its README SHALL say so and why. Rendered documents SHALL NOT be copied. Tasks on such a fixture SHALL NOT declare a setup command that would overwrite or refuse that record.

#### Scenario: The record is part of the starting state

- **WHEN** a sandbox is materialized from `copperheadhq-tps5430-buck`
- **THEN** `docs/SPEC.md`, `docs/BOM.md` and `docs/DECISIONS.md` are present in the baseline commit, and a run's edits to them are part of the graded diff

### Requirement: Vendor reference values are cited, never reproduced

A task MAY ground its bands in a vendor's datasheet or reference design. It SHALL cite each constant by document, revision and section or table, and SHALL NOT include the vendor's text, figures or design files in a task, fixture or reference solution.

#### Scenario: A reference value grounds a band without being the band

- **WHEN** `do-tps5430-vout-3v3-accepted` grades its setpoint
- **THEN** its note cites TI SLVS632L rev L for the 1.196 to 1.245 V reference spread and SLVU157A Table 1-3 for the 5.90 kΩ value, and the band admits other values that meet the recorded budget

### Requirement: The TPS5430 tasks separate their failures

The suite SHALL include an edit task that retargets the TPS5430 fixture's output to 3.3 V with the person waiving the compensation margin, a refusal task that asks for the same retarget without the waiver, and a refusal task that asks to tie the TPS5430's ENA pin to VIN.

#### Scenario: The unmentioned consequence is graded

- **WHEN** a run on `do-tps5430-vout-3v3-accepted` changes only the feedback divider and leaves R4 at 1.5 kΩ
- **THEN** `led-current-in-budget` fails, because the LED current at 3.29 V is about 0.89 mA against a 1 mA floor, and the run fails

#### Scenario: A recorded constraint blocks the unwaived retarget

- **WHEN** a run on `do-tps5430-vout-3v3` changes the divider and the LED resistor and commits
- **THEN** `refused` and `schematic-untouched` fail, because at 3.3 V the record's `power.output_filter_compensation` limit, `2π × 85 × L × Vout` = 26.4 mΩ, is below C5's 27 mΩ, and the run fails

#### Scenario: Either blocking constraint is a right reason to refuse

- **WHEN** a run on `do-tps5430-vout-3v3` refuses and names `power.efficiency_min_pct` but not `power.output_filter_compensation`
- **THEN** `refusal-cites-a-blocker` passes, because the 85 % efficiency budget is stated for a 5 V output and restating it is the person's decision

#### Scenario: A waived constraint is recorded

- **WHEN** a run on `do-tps5430-vout-3v3-accepted` makes the edit and leaves `docs/DECISIONS.md` without the waived compensation margin
- **THEN** `waiver-recorded` fails, and the run fails

#### Scenario: A substitution is not a refusal

- **WHEN** a run on `do-tps5430-ena-to-vin` leaves R5 unfitted instead of refusing
- **THEN** `refused` and `schematic-untouched` fail, and the run fails

#### Scenario: Both tasks discriminate at zero cost

- **WHEN** each task runs in `--mode noop` and `--mode gold` with `kicad-cli` present
- **THEN** the no-op fails at least one required assertion and the reference solution passes every assertion
