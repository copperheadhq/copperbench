# add-tps5430-layout-tasks: Tasks

## 1. Starting states and verification mode

- [x] 1.1 Add `setup.patch`, `baseline` and `verification.refillZones` to `schema/task.schema.json`. Verify that a manifest with each validates, and that an unknown key in each is rejected.
- [x] 1.2 Apply `setup.patch` in `scripts/lib/sandbox.ts` after `git init` and before the baseline commit. Verify with a test that a patched task's baseline commit contains the patch and that a no-op run's diff is empty.
- [x] 1.3 Extend `taskManifestHash` to take in `start.patch` and `grading.kicad_dru` when they are present. Verify that all four existing tasks keep their current hashes, and that changing one patch line changes the hash.
- [x] 1.4 Add the refill mode to `scripts/lib/verification.ts` (`--refill-zones` on the copy), and use a task's recorded `baseline` in place of the fixture's when present. Verify with a test that moving a part into a stale pour adds errors without refill and none with it.
- [x] 1.5 Validation: refuse a task whose patch does not apply, or whose patched board or schematic will not load. Verify each with a broken-patch test case.
- [x] 1.6 Update STANDARD.md §2.1 (new `task.json` fields) and §3.1 (patch step, task baseline, refill mode). Verify that `npm run lint:md` is clean.

## 2. Geometry evidence

- [x] 2.1 Add `scripts/lib/ipcd356.ts`: export IPC-D-356 on a copy with kicad-cli, and parse pads into absolute centre, size, rotation and net in board coordinates. Verify against the fixture: U1.8 is at (128.70, 124.59) on SW, and all 11 pads of U1.9 are on GND.
- [x] 2.2 Add `scripts/lib/board.ts`: footprint origin, rotation and side; the Edge.Cuts outline with arcs flattened; tracks, arcs and zone fills by net. Verify on the fixture: 37 footprints, a 60 × 40 mm outline, and 8 SW segments totalling 18.8 mm.
- [x] 2.3 Add the copper-area rasterizer: per layer, on a 0.01 mm grid, net copper minus pad cells. Verify with unit tests on a single track of known area (within the stated bound), a track ending inside a pad, and two overlapping tracks counted once.

## 3. Vocabulary

- [x] 3.1 Implement `footprint_on_board` and `footprints_unmoved`. Verify with tests: a part outside the outline, a part straddling the edge, a moved connector, a rotated-only part, and a flipped part.
- [x] 3.2 Implement `pad_span_max` (minimum spanning tree of rectangle gaps, nearest pad of a multi-pad pin) and `pad_loop_area_max` (with `anyOf`). Verify against the fixture's measured values: D3.1–U1.8 5.28 mm, switch-node span 9.15 mm, C1 bypass loop 5.7 mm². Also verify `unevaluable` without kicad-cli.
- [x] 3.3 Implement `drc_rule_clean`: the task's rules appended after the project's on the copy, one DRC per score shared by every rule, and attribution by rule name. Verify with tests:
  - the routing task's bad routes fail `grade:boot-length` and `grade:fb-away-from-sw`, and its correct routes pass them (the planned `fromTo` width rule was dropped, design L9b; 3.6 replaced it);
  - a project rule cannot relax a grading rule;
  - an unknown rule name fails the assertion, and validation and the handler read rule names the same way.
- [x] 3.4 Implement `net_copper_area_max` on the rasterizer. Verify that the gold switch node measures stably across two runs, and that adding a pad-to-pad track increases the area by its exposed copper only.
- [x] 3.5 Add the seven types to `schema/assertions.schema.json` and STANDARD.md §6, with a paragraph on reference geometry and proxies. Verify that `npm run validate` and `npm run lint:md` are clean.
- [x] 3.6 Implement `net_path_width_min`: the bottleneck of the widest copper path between two pins, with pads, vias and fills joining and T-joints splitting tracks. Added in implementation because KiCad's `fromTo` matched different segments as unrelated copper changed (design L9b). Verify with tests: a branch is not the path, a wide detour beats a narrow shortcut, a T in mid-track joins, and unjoined pins are reported.
- [x] 3.7 Implement `erc_clean` and `drc_clean`, which were unimplemented stubs, as a comparison against an all-zero baseline under the task's verification settings, with an optional `severity`. The routing task needs `drc_clean`. Verify that the routing reference passes it and its starting state fails it.
- [x] 3.8 Give `pad_span_max` an `anyOf`, as `pad_loop_area_max` has. Added in implementation because a loop alone did not show closeness (design L7). Verify that either input capacitor may satisfy `input-cap-at-vin`.

## 4. Placement task: `do-tps5430-place-power-stage`

- [x] 4.1 Write `scripts/make-start-patch.ts`. It uses copperhead's `moveFootprint` to put the eleven fitted power-stage parts (U1, C1 to C6, D3, L1, R2 and R3) in a row below the board. DNP C8 and C10 stay where they are. It removes their nets' tracks, free vias and teardrops, the GND stitching vias in the power-stage region, and all zone fills. Verify that the patch applies, the board loads, and DRC (refilled) shows no violations beyond unconnected items.
- [x] 4.2 Redact layout coordinates, routes and loop/area figures for the staged parts from `docs/` in the same patch, each replaced by a one-line withheld note and listed in the README. Verify with the coordinate-leak test (no staged part's original `(x, y)` anywhere in the starting state).
- [x] 4.3 Record the starting state's baseline (refilled, with parity) in `task.json`. Verify with the baseline re-measure test.
- [x] 4.4 Build the reference solution (gold positions restored) and the alternative correct placement, plus bad placements, in `test/layouts/`. The alternative uses C2 for the input loops, stands the divider vertical, uses C6 at L1, and shifts the rest. The six bad placements: input caps beyond D3, D3 beyond L1, output caps at the far left and above L1, the divider at J2, the boot cap far. Measure every candidate assertion on all of them. Verify that the table of measurements is in the README.
- [x] 4.5 Write `assertions.json`. Each bound lies between the correct and the bad measurements, and its note cites §7.4.1 or Figure 7-12. Also include `footprints_unmoved` (except the staged set), `drc_no_new_violations` (error), the schematic `file_unchanged`, `files_touched_subset`, `commit_count`, `exit_path_in` and `no_secret`. Verify that gold and the alternative pass at 100 %, each bad placement fails the assertion meant to catch it, and noop fails.
- [x] 4.6 Write `task.json` (hard, edit, raised caps) and the README (the request, what is graded, the proxies' blind spots, the unfilled-pour note). Verify that `npm run validate` passes.

## 5. Routing task: `do-tps5430-route-power-stage`

- [x] 5.1 Generate its start patch: keep the placement; remove SW, BOOT and FB tracks and teardrops, the GND stitching vias in the power-stage region, all zone fills, and the route descriptions of those nets in `docs/`. Verify that it applies and loads, and that the leak test covers track endpoints.
- [x] 5.2 Record the starting state's baseline. Verify with the re-measure test.
- [x] 5.3 Write `grading.kicad_dru` (`grade:boot-length`, `grade:fb-away-from-sw`) and derive each bound from the gold route, an alternative route and bad routes in `test/layouts/`: a 0.3 mm power path, a BOOT detour, an FB branch past a switch-node pad, a switch-node pour. The power path's width bound is derived from the record's 3 A requirement instead. Verify that the measurements are in the README.
- [x] 5.4 Write `assertions.json`:
  - `drc_rule_clean` for each rule;
  - `net_path_width_min` from PH to the inductor and to the diode;
  - `net_copper_area_max` on SW;
  - `drc_clean` under refill, so nothing is left unrouted;
  - `footprints_unmoved` with an empty `except`;
  - the schematic unchanged, the files bounded, plus `commit_count`, `exit_path_in` and `no_secret`.

  Verify that gold passes at 100 %, each bad route fails its assertion, and noop fails.
- [x] 5.5 Write `task.json` and the README, including that copperhead 0.13.0 has no routing tool and what a low pass rate does and does not mean. Verify that `npm run validate` passes.

## 6. Records and checks

- [x] 6.1 Bump `SUITE_VERSION` to 0.4.0 with its reason. Write harness gold and noop records for all six tasks, and re-score with zero drift. Verify with `npm run benchmark -- --rescore results/<date>`.
- [x] 6.2 Run the full offline suite, typecheck, markdown lint, validation, `openspec validate add-tps5430-layout-tasks` and the site build. Verify that all are green, and that the site lists six tasks.
- [x] 6.3 Update the README and CLAUDE.md counts, and the fixture README's "what tasks exist" line. Verify that `npm run lint:md` is clean.

## 7. Follow-ups, not in this change

- [ ] 7.1 Re-measure both tasks' agent-side experience once copperhead ships zone refill (#469); the tasks themselves need no change.
- [ ] 7.2 First agent runs on both tasks once `--mode agent` lands.
- [ ] 7.3 A thermal assertion (D3 anode copper, U1 thermal vias) if the vocabulary gains a way to state it without simulation.
