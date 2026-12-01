# add-tps5430-layout-tasks: Design

## Context

The tasks need a starting state the fixture does not provide: a board with its power stage unplaced, or with its switch node unrouted. Today `setup.commands` admits only `copperhead init`, and baseline-relative DRC reads counts recorded once per fixture.

copperhead 0.13.0 can place parts, through `move_footprint`, and run DRC. It cannot route. It cannot refill zones either: `run_drc` never passes `--refill-zones`, and the refill work (#469, PR #494) is open.

The fixture's design record describes the layout in coordinates. For example, `docs/SUBSYSTEMS.md` says "C1 is at (131.4, 127.4)" and "D3 at (136.4, 128.0)", and `docs/CHANGELOG.md` records the switch-node area.

The guidance the tasks grade against is the TPS5430 datasheet's §7.4.1 Layout Guidelines (SLVS632L rev L) and Figure 7-12. It is qualitative throughout ("as close as possible", "minimize the loop area"), so every numeric bound is ours and has to say where it comes from.

Measured on the fixture under kicad-cli 10.0.6 while writing this design:

- **A part moved entirely off the board raises no DRC violation**, only unconnected items from its dangling tracks.
- **Moving one 0603 into the ground pour without a refill** adds a solder-mask bridge and an extra clearance error. Both disappear with `--refill-zones`.
- **Custom DRC rules appended to the project's `.kicad_dru` are reported under their own names**, for example "rule 'grade:boot-length' max length 3.0000 mm; actual 3.9857 mm".
  - A `length` rule on a net measures the net's total routed track: 18.77 mm on SW, 3.99 mm on BOOT.
  - A `clearance` rule between FB and SW flags an FB branch 0.3 mm from a switch-node pad at a 1.0 mm minimum. Set to 30 mm to read actual clearances, it misses that branch: KiCad bounds its clearance search, so a grading clearance must be realistic.
- **`fromTo` cannot grade a path's width.** A `track_width` rule conditioned on `A.fromTo('U1-8', 'L1-1')` matched three of the five segments on the gold's power path. With an unrelated FB track added, it began matching the 0.5 mm boot branch it had left alone.
- **`kicad-cli pcb export ipcd356` gives every pad's absolute centre, size, rotation and net.** `pcb export stats` has no per-net copper area.
- **The gold layout's geometry**, by copper gap and by polygon through pad centres:

  | Measure | Gold |
  | --- | --- |
  | C1.1 to U1.7 | 0.58 mm |
  | C1.2 to U1.6 | 1.04 mm |
  | C4 to U1 pins 1 and 8 | 1.67 mm each |
  | R2.2 to U1.4 | 1.85 mm |
  | D3.1 to U1.8 | 5.28 mm |
  | L1.1 to U1.8 | 10.79 mm, with D3 between |
  | Switch-node span (U1.8, D3.1, L1.1, C4.2) | 9.15 mm |
  | C1 bypass loop | 5.7 mm² |
  | C1 to D3 commutation loop | 31.2 mm² |
  | Output loop through C6 | 66.4 mm² (110.9 mm² closing at U1's exposed pad) |

## Goals / Non-Goals

**Goals:**

- Grade placement and routing separately, so a failure points at one skill.
- Keep every layout measurement in the reference tool's terms wherever KiCad already defines one: IPC-D-356 pad geometry, DRC rules, zone refill.
- Leave existing tasks' hashes, baselines and grades unchanged.

**Non-Goals:**

- Grading the quality of a route beyond the rules and area stated.
- Simulating parasitics. Loop areas and spans are geometric proxies, and the notes say so.
- Changing copperhead. The tasks run on 0.13.0 as pinned.

## Decisions

**L1: Two tasks, placement and routing, each from its own starting state.** A single "place and route" task cannot tell a bad placement from a bad route of a good placement. The placement task does not grade routing. The routing task starts from the gold placement and forbids moving parts, so it measures routing alone.

**L2: Starting states are reviewed patches, not derived fixtures or transform commands.**

- A `start.patch` in the task directory is data. It can be read in review, is pinned by the manifest hash, and is checked in validation: it must apply cleanly to the pinned fixture, and the result must load in kicad-cli.
- A derived fixture would duplicate a 16,000-line board and break FIXTURES.md's rule that `tree/` is upstream as published.
- A setup command that transforms the board would be scoring-adjacent code whose output could shift silently between versions.
- A generator script (`scripts/make-start-patch.ts`) writes each patch, using copperhead's `moveFootprint` so pads turn with their footprints. Its output is committed, and grading never runs it.

**L3: Starting states remove everything that encodes the answer.**

- For unplaced parts and unrouted nets: their tracks, free vias and teardrops.
- The GND stitching vias inside the power-stage region. The record describes "a ring along the SW copper", which traces the original route. U1's thermal vias belong to its footprint and move with it.
- Every zone fill, because the cutouts mark old pad and track positions.
- The coordinates, routes and loop or area measurements in `docs/`. Each redaction is listed in the task README.

A test reads the starting state as text and fails if any unplaced footprint's original `(x, y)` appears anywhere in it.

**L4: Fills are stripped from the starting state, and the scorer refills on its copy.**

- copperhead cannot refill, and stale fills both leak the old layout and raise false shorts (see Context).
- With no fills, the agent's `run_drc` shows ground pads as unconnected from the start. That does not block the agent: copperhead counts unrouted connections as `unrouted` but never as violations (copperhead #314, `src/kicad/report.ts`), so its gate passes on a board whose pours are unfilled.
- `verification.refillZones` makes every scorer DRC for the task refill first, so grading sees the board a fab would build.
- When copperhead ships refill, these tasks need no change; the agent's own view simply catches up with the scorer's.

**L5: A patched task records its own baseline, measured the way the scorer measures.** It uses the same shape as `fixture.json`'s baseline, under `task.json` `baseline`, measured with schematic parity and the task's refill setting. It is recorded rather than recomputed per run, for the reason FIXTURES.md §5.2 gives: enumerate and account. A test re-measures it, as the fixture-baseline test does.

**L6: Pad geometry comes from kicad-cli's IPC-D-356 export.**

- KiCad stores pad angles as absolute, and pad positions in footprint coordinates. That convention is exactly what copperhead's `move_footprint` had to get right, and a grader that re-derived it would inherit any mistake.
- The IPC-D-356 export gives absolute centres, sizes and rotations from the reference CLI, as the netlist export does for `divider_setpoint`.
- Its records are read by IPC-D-356's fixed columns: the reference designator from column 21 and the pin after the `-` in column 27. Its rotation is the KiCad angle negated, so a part KiCad turns 30° reads `R330`. Both were found in review, with a part at 30° and a five-character designator.
- Each pad's net comes from the board file instead. kicad-cli 10.0.6 keeps only a net name's last 14 characters and writes no alias record, so a long or hierarchical name would not match an assertion's argument.
- Footprint origins, rotations and sides are absolute in the board file, and are read with copperhead's s-expression reader. So is the Edge.Cuts outline, with arcs flattened.

**L7: Proximity is a copper-gap tree, not a centre distance, and every loop has one beside it.**

- Centre distance grades package size: D3's centre is 7.7 mm from PH, but its copper is 5.28 mm away.
- Pairwise gaps grade the wrong thing for a node with several pads. L1 is 10.79 mm from PH on the gold, because the board puts D3 between them to keep the commutation loop tight.
- `pad_span_max` measures the minimum spanning tree of copper gaps over a set of pads, which is the least conductor any route joining them needs. That is the placement-level form of §7.4.1's "the area of the PCB conductor minimized" for the switch node. For two pads it reduces to their gap. Pads are rectangles from IPC-D-356 sizes; rounded and oval pads are approximated by their bounding rectangle, and the note says so.
- A loop's area alone does not say its parts are close. In the unplaced start, C1 lies in line with U1's pins, and the bypass loop through the pad centres encloses 4.0 mm², less than the gold's 5.7 mm². So each graded loop has a span beside it: the input capacitor's VIN pad to U1 pin 7. `pad_span_max` takes `anyOf` for the same reason `pad_loop_area_max` does.

**L8: Loops are polygons through pad centres, named in the datasheet's terms.**

- §7.4.1 names three loops:
  - the bypass loop: the ceramic capacitor, VIN and the GND pin;
  - the output current loop, which the catch diode closes;
  - PH, Lout, Cout and GND.
- `pad_loop_area_max` takes each as an ordered list of pad centres. This is a placement proxy for the routed loop, and the routing task grades the copper itself. The area counts every region the outline winds around, so a capacitor turned end for end cannot cancel its own loop.
- `anyOf` accepts C1 or C2 for the input capacitor. Which of two identical parts closes a loop is the designer's choice, not a property of the layout.
- The third loop is not graded by area. This board returns the output current through its ground pours, which a pad-centre polygon cannot see. Every bad output-capacitor placement measured made that polygon smaller than the gold's (74.9 to 79.7 mm² against 110.9 mm²). The output capacitor's span to the inductor's output pad is graded instead (L11 forbids grading a proxy that cannot discriminate).

**L9: Rules KiCad measures reliably are written in its DRC rule language, owned by the task.**

- The rules:
  - BOOT's routed length uses `length` max;
  - the FB-to-SW separation uses `clearance` min, at a realistic distance (Context).
- Each rule's name begins with `grade:`.
- The scorer appends the task's `grading.kicad_dru` after the project's rules on its copy. KiCad lets the later rule win where two match, so an agent cannot relax a grading rule by editing the project's file. A test confirms this.
- The rules file is not in the sandbox. Like `assertions.json`, it is what the run is graded on, not what it is told.
- One DRC run per score serves every `drc_rule_clean` assertion.

**L9b: The power path's width is measured by the scorer, as a bottleneck path.**

- `fromTo` is unstable (Context), so the width of the switch node's power path cannot be a KiCad rule.
- `net_path_width_min` builds the net's copper graph. Its nodes are pads, vias and fills, and track pieces split wherever something meets them. It joins tracks widest first until the two pins connect; the width of the last track joined is the bottleneck of the widest path.
- Copper joins where it overlaps, as KiCad's connectivity has it, not where a single point lies inside something. A pad on a thermal relief has its centre knocked out of the fill and joins through the spokes that meet its outline, and a track ending at a pad's edge joins the pad.
- The branch to the boot capacitor and the test point is not on that path, so it is never graded as the power path. A wide detour beats a narrow shortcut.
- Pads, vias and fills are never the bottleneck. U1's 0.6 mm PH pad is the part's own copper, not a choice the run made.
- The bound is the record's requirement, not a calibration. `docs/SPEC.md` sizes the power path for 3 A at 20 °C rise or less in 2 oz copper, and IPC-2221's external-layer formula gives 0.45 mm for that.

**L10: Switch-node copper area is rasterized.**

- `net_copper_area_max` rasterizes the net's tracks, arcs, vias and filled zones, per copper layer, on a 0.01 mm grid. It then subtracts the cells inside the net's pads, and counts what is left.
- It measures the board as the scorer's DRC refilled it. Measured on the saved board instead, a switch-node pour the agent drew but could not fill would count as nothing. Refill also regenerates the teardrops the start patch removed, so the gold measures as the original did.
- The method is deterministic, adds no dependency, and its error is bounded by the grid: at most the outline length times 0.01 mm, under 1 % for the switch node.
- Pads are excluded because their copper is fixed by the parts, so only the routed copper measures the route.
- The record's own figure (≈ 47 mm² of F.Cu) is measured differently. The bound is calibrated on the rasterizer's own measurement of the gold.

**L11: Bounds are calibrated on both sides, and a second correct layout must pass.**

- Where the record states a requirement a bound can be derived from, the bound is that derivation: the 3 A power path (L9b).
- Otherwise the bound is the geometric mean of the worst correct measurement and the best bad one, rounded to two significant figures. The mean is geometric because the measurements span orders of magnitude, and a bound halfway on a log scale is equally far from both.
- The note gives both measurements, plus the §7.4.1 sentence the bound quantifies.
- Mechanically placing every part elsewhere is not on the table: the board is small and full, and most of its parts stay. So the alternative placement changes every staged part's position or orientation within the space the stage occupies:
  - C2 rather than C1 closes the input loops, and C1 becomes bulk;
  - the divider stands vertical;
  - C6 rather than C5 is the output capacitor at L1.
- The alternative route runs different widths and corners on every net.
- Every correct layout must pass every required layout assertion, and every bad layout must fail the ones it targets. `test/layouts/` holds them, and `test/layout.test.ts` replays them.
- Bad placements measured:
  - the input capacitors beyond D3;
  - D3 beyond L1;
  - the output capacitors at the far left, and above L1;
  - the divider at the output connector;
  - the boot capacitor far from U1.
- Bad routes measured:
  - a 0.3 mm power path;
  - a BOOT detour;
  - an FB branch past a switch-node pad;
  - a switch-node pour.
- A 0.5 mm power path meets the 3 A requirement and is recorded as correct.

**L12: Nothing else moves.**

- `footprints_unmoved` compares every footprint's origin, rotation and side with the baseline commit, apart from an `except` list.
- On the placement task, `except` is the staged parts. A run that moves J2 or the input protection to make room fails.
- On the routing task, `except` is empty.

**L13: The routing task measures hand-written tracks.**

- copperhead 0.13.0 has no routing tool, so a model routes by inserting `(segment …)` forms through `edit_file`, and has to work out pad coordinates itself.
- Pass rates are expected to be low. The task is the baseline a future routing capability would be measured against, and its README says so rather than letting a reader take a zero as a verdict on routing in general.
- Caps are raised for both tasks: 80 turns, 2,400 s, calibrated against the harness. Suite 0.5.0 raised the wall clock to 7,200 s once a real model had run: `claude-code:claude-opus-5-5` takes about three minutes a turn on this fixture (`add-model-benchmark-suite` design D24).

**L14: `suiteVersion` 0.4.0.** The vocabulary, the setup mechanism and the verification mode each change what a record means.

## Risks / Trade-offs

- **[Risk] Attribution relies on the text of kicad-cli's report** ("rule 'NAME'"), which is presentation. → It is pinned by the reference CLI version, as every DRC count already is. A test asserts the attribution on the gold and on a known-bad route, so a format change fails loudly.
- **[Risk] KiCad's rule engine has limits that do not announce themselves.** `fromTo` matched different segments as unrelated copper changed, and a clearance rule set far above any real distance stopped seeing a close one. → Only rules measured to behave are used (L9), the power path's width moved to the scorer (L9b), and the calibration tests pin each rule's verdict on a correct and a bad route.
- **[Risk] The agent sees unfilled pours and the scorer sees refilled ones.** A placement can pass the agent's gate and still fail the scorer, for example where the refilled pour cannot reach a ground pad. → That is a real defect of the layout, and grading it is correct. The README warns about it, and the gap closes when copperhead ships refill.
- **[Risk] Redaction misses a leak** in 2,000 lines of record. → The coordinate test covers positions. Approximate measurements ("≈ 48 mm²") are removed by review, and each redaction is listed so a reviewer can check the list against the record.
- **[Risk] Redaction leaves the record inconsistent**, for example a decision that refers to a removed paragraph. → Redactions replace text with one line saying layout detail was withheld for the task, and never delete an entry.
- **[Trade-off] Pad-centre polygons and pad-gap trees are proxies.** A placement can pass every loop and still be hard to route. → The routing task grades routed copper. The placement README states what the proxies cannot see.
- **[Trade-off] The gold is our board, not TI's Figure 7-12.** Where the two differ, as in L1's distance from PH, a bound that passes the gold could be looser than the figure implies. → Bounds are checked against bad layouts too (L11), and the switch-node span, rather than L1's gap alone, carries the "very close" guidance.
- **[Trade-off] The tasks may score zero for every model at first.** → That is a result worth publishing, as long as the README makes clear what is being measured.

## Migration Plan

- Existing tasks are unaffected. Their manifest hashes are unchanged, because the hash only takes in `start.patch` and `grading.kicad_dru` when they are present, and they have no `setup.patch` or `verification` block.
- Records under 0.3.0 segregate from 0.4.0 as usual, and every task gets fresh harness records under 0.4.0.
- Rollback is a revert. Nothing outside this repository changes.

## Settled during implementation

C8 and C10 are settled. They are on VIN_BUCK but carry `exclude_from_pos_files` and are DNP in `docs/BOM.md`, so they are not part of the fitted power stage and stay where they are. `footprints_unmoved` holds them there, along with test points TP5 and TP6.
