# model-benchmark — Delta Spec

## ADDED Requirements

### Requirement: A task may start from a patched fixture

A task MAY declare `setup.patch`: a patch file in the task directory that the runner SHALL apply to the copied fixture after `git init` and before the baseline commit, so the patched tree is the run's starting state and no diff assertion measures the patch. The patch SHALL be part of the task's manifest hash. A task with a patch SHALL record its own `baseline` counts for its starting state: DRC counts when the patch changes the board, and ERC counts when it changes the schematic. Baseline-relative assertions SHALL compare against those counts instead of the fixture's. Validation SHALL refuse a task whose patch does not apply cleanly to its pinned fixture, or whose patched board or schematic will not load in the reference `kicad-cli`. A task without a patch SHALL keep its existing manifest hash.

#### Scenario: The patch is starting state, not graded work

- **WHEN** a task's patch moves eleven footprints off the board and the run then changes nothing
- **THEN** the diff from the baseline commit is empty, and `file_unchanged` on the board passes

#### Scenario: A stale patch is refused before any run

- **WHEN** a task's patch no longer applies to the fixture its manifest pins
- **THEN** validation fails, naming the task and the patch, and the runner refuses the task

#### Scenario: The patch is pinned like the manifest

- **WHEN** one line of a task's `start.patch` changes
- **THEN** the task's manifest hash changes, and records written before the change no longer share a leaderboard row with records written after it

### Requirement: A layout starting state does not carry its answer

When a task's patch unplaces footprints or unroutes nets, the starting state SHALL NOT contain any of the following:
- the original position of any unplaced footprint;
- the tracks, free vias or teardrops of any unrouted net;
- zone fills, whose cutouts record the removed copper;
- text in the design record that gives a removed position, route or loop measurement.

Validation SHALL check that no unplaced footprint's original coordinates appear anywhere in the starting state.

#### Scenario: A coordinate left in the docs is caught

- **WHEN** a starting state's `docs/SUBSYSTEMS.md` still says where D3 was before it was unplaced
- **THEN** validation fails, naming the file and the footprint

### Requirement: Verification may refill zones

A task MAY set `verification.refillZones`. When it is set, every DRC the scorer runs for that task SHALL refill zones on the scorer's copy before checking, and the task SHALL record its own DRC `baseline`, measured the same way. The sandbox itself SHALL NOT be modified.

#### Scenario: A part placed in a pour is graded on refilled copper

- **WHEN** a run places a capacitor inside the ground pour of a board whose starting state has no fills, and the task sets `verification.refillZones`
- **THEN** the scorer's DRC sees the pour refilled around the capacitor's pads, and reports no short that a refill would clear

### Requirement: Strict verification is evaluated

`erc_clean` and `drc_clean` SHALL be evaluated, no longer reported as unimplemented. Each passes when the reference `kicad-cli` report, run under the task's verification settings, has nothing at the requested severity (default error). `drc_clean` also requires no unrouted connection and no schematic-parity issue. Without `kicad-cli` they SHALL be `unevaluable`.

#### Scenario: An unrouted connection fails strict DRC

- **WHEN** a routing run leaves one connection of the switch node unrouted, and the task asserts `drc_clean`
- **THEN** the assertion fails, naming the unconnected-item count

### Requirement: Placement assertions grade reference-CLI geometry

The vocabulary SHALL include four placement assertion types. Pad positions and sizes SHALL come from the IPC-D-356 netlist the reference `kicad-cli` exports from a copy of the end-state board. Each pad's net and the footprint origins SHALL come from the board file, because the export keeps only a net name's last 14 characters. A pad-based assertion SHALL be `unevaluable` without `kicad-cli`. A pin with several pads, such as an exposed pad with thermal vias, SHALL be measured at whichever of its pads gives the smallest result.

- **`footprint_on_board`** passes when every pad of every named footprint lies inside the board outline.
- **`footprints_unmoved`** passes when every footprint not in its `except` list has the same position, rotation and side as at the baseline commit.
- **`pad_span_max`** passes when the shortest tree of copper gaps joining the listed pads is at most `max` millimetres. That is the least conductor any routing of them needs. For two pads it is their copper gap, zero when they overlap. With `anyOf`, it passes when any one of several listed pad sets does.
- **`pad_loop_area_max`** passes when the polygon through an ordered list of pad centres encloses at most `max` square millimetres. With `anyOf`, it passes when any one of several listed loops does.

#### Scenario: A part left off the board fails

- **WHEN** a placement run leaves D3 outside the board outline
- **THEN** `footprint_on_board` naming D3 fails, giving D3's position and the outline's bounds

#### Scenario: Proximity is copper to copper

- **WHEN** D3's cathode pad centre is 7.7 mm from U1 pin 8's, and the copper gap between the two pads is 5.28 mm
- **THEN** `pad_span_max` over `D3.1` and `U1.8` measures 5.28 mm

#### Scenario: A node's span is its shortest tree

- **WHEN** the switch-node pads `U1.8`, `D3.1`, `L1.1` and `C4.2` are pairwise 1.67 mm (C4.2 to U1.8), 5.28 mm (U1.8 to D3.1), 2.20 mm (D3.1 to L1.1) and 10.79 mm (U1.8 to L1.1) apart in copper
- **THEN** `pad_span_max` over the four measures 9.15 mm, the sum of the three shortest gaps that join them

#### Scenario: Either input capacitor may close the loop

- **WHEN** a run places C2 rather than C1 against U1's VIN and GND pins, and the task asserts the bypass loop with `anyOf` over C1 and C2
- **THEN** the assertion passes on C2's loop

#### Scenario: Moving something outside the power stage fails

- **WHEN** a placement run moves output connector J2 to make room
- **THEN** `footprints_unmoved` fails, naming J2 and its baseline and end positions

### Requirement: Routing assertions grade path width, task-owned rules and copper area

The vocabulary SHALL include three routing assertion types. Each measures copper on the end-state board as the scorer's DRC leaves it: refilled when the task sets `verification.refillZones`, as saved otherwise. A zone the run drew but could not fill therefore counts as the copper the fab would pour.

**`net_path_width_min`** passes when the widest copper path on a net between two pins narrows to no less than `min` millimetres at its narrowest track. Pads, vias and zone fills join what their copper meets, and are never the narrowest point. Copper SHALL join where it overlaps, as KiCad's connectivity has it: tracks where one's end lies within both half-widths of the other, a track and a pad where the track's copper reaches the pad's outline, and a pad and a fill where the pad's outline meets the fill, thermal spokes included.

**`drc_rule_clean`** passes when a rule named in the task's grading rules file raises no DRC violation.
- The scorer SHALL append the task's rules after the project's own rules on its copy of the sandbox, and run DRC under the task's verification settings.
- It SHALL attribute each violation to the rule that the reference `kicad-cli` report names.
- Grading rule names SHALL begin with `grade:`.
- The grading rules file SHALL live in the task directory and SHALL NOT be copied into the sandbox.

**`net_copper_area_max`** passes when the copper area of a net's tracks, arcs, vias and zone fills, minus the area its pads cover, is at most `max` square millimetres. The area SHALL be measured on a stated grid, and the grid's error bound SHALL be documented.

#### Scenario: A thin branch off the power path is not the power path

- **WHEN** the switch node leaves U1 pin 8 at 1.0 mm and runs at 2.0 mm to D3 and L1, and a 0.5 mm branch from it serves the boot capacitor and a test point
- **THEN** `net_path_width_min` from `U1.8` to `L1.1` measures 1.0 mm

#### Scenario: A wide detour beats a narrow shortcut

- **WHEN** two pins are joined both by a 0.3 mm track and by a 1.5 mm route around it
- **THEN** `net_path_width_min` between them measures 1.5 mm

#### Scenario: A grading rule fails only its own assertion

- **WHEN** a routing run takes an FB branch within 0.3 mm of a switch-node pad, and the task grades `grade:fb-away-from-sw` at 1.2 mm minimum clearance
- **THEN** `drc_rule_clean` for that rule fails, and the assertion for `grade:boot-length` is unaffected

#### Scenario: Editing the project's rules cannot relax a grading rule

- **WHEN** a run adds a rule to the project's `.kicad_dru` allowing 0.1 mm between FB and SW
- **THEN** the grading rule, appended after it, still governs that clearance, and the branch fails

#### Scenario: Pad copper is not routed copper

- **WHEN** a 1 mm track joins the centres of two 2 mm pads 10 mm apart
- **THEN** `net_copper_area_max` measures 8 mm², the track between the pads' facing edges

#### Scenario: An unfilled pour counts as poured

- **WHEN** a routing run adds a switch-node copper zone that it cannot fill, and the task sets `verification.refillZones`
- **THEN** `net_copper_area_max` measures the zone as the refill pours it

### Requirement: Layout thresholds are calibrated on both sides and cited

Each layout assertion's bound SHALL lie between a measured correct layout and a measured incorrect one, and both measurements SHALL appear in the assertion's note. Where the design record states a requirement the bound can be derived from, such as a current to carry, the bound SHALL be that derivation. Otherwise it SHALL be the geometric mean of the worst correct measurement and the best incorrect one, rounded to two significant figures. The note SHALL also cite the datasheet guidance the bound quantifies, by document and section. A proxy that cannot separate correct from incorrect layouts on the task's board SHALL NOT be graded, and the task README SHALL say why. A task SHALL be accompanied by at least one correct layout other than its reference solution. That layout SHALL pass every required assertion, as evidence that the bounds grade properties of a layout rather than one set of positions.

#### Scenario: A second correct placement passes

- **WHEN** the alternative placement, which closes the input loops with C2 rather than C1, stands the divider vertical, uses C6 rather than C5 at the inductor, and shifts or turns every other staged part, is scored on `do-tps5430-place-power-stage`
- **THEN** every required layout assertion passes

#### Scenario: A proxy that cannot discriminate is not graded

- **WHEN** every bad output-capacitor placement measured makes the pad-centre output loop smaller than the reference's, because the board returns that current through its ground pours
- **THEN** the task does not grade the output loop's area, grades the output capacitor's distance from the inductor instead, and its README records the measurements

#### Scenario: A documented bad placement fails its bound

- **WHEN** the input capacitors are placed on the far side of D3 from U1
- **THEN** the bypass loop assertion fails, with an area larger than the bound its note derives
