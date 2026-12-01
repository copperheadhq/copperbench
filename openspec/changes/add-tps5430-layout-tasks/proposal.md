# add-tps5430-layout-tasks: Proposal

## Why

Every copperbench task grades the schematic, the design record or the transcript. None grades the board, and on a switching regulator that is where most of the vendor's guidance lives: the TPS5430 datasheet's layout section (SLVS632L rev L, §7.4.1) sets out what a correct power-stage layout does, and copperhead already gives a model a placement tool, `move_footprint`. The `copperheadhq-tps5430-buck` fixture is the right first board for this. Its layout is DRC-clean with zones refilled, it was reviewed against that guidance, and the reviews are written down. That gives the tasks a gold layout to calibrate against and a guideline to cite.

## What Changes

- **Two hard tasks on `copperheadhq-tps5430-buck`.**
  - `do-tps5430-place-power-stage` (edit). The task starts with the power stage off the board and unrouted. The staged parts are U1, input capacitors C1 to C3, boot capacitor C4, catch diode D3, inductor L1, output capacitors C5 and C6, and divider R2/R3. The request is to place them. Grading:
    - every staged part is on the board, with no new DRC errors once zones are refilled;
    - the input bypass, commutation and output loops are small;
    - the boot capacitor, inductor and catch diode sit close to the PH pin, and the divider close to VSENSE;
    - nothing outside the power stage has moved.
  - `do-tps5430-route-power-stage` (edit). The task starts with the placement intact and the SW, BOOT and FB nets unrouted. The request is to route them. Grading:
    - every connection is made, with zones refilled;
    - the SW power path, from PH to the inductor and to the diode, is wide enough for the 3 A the record requires, and the routed switch-node copper has a maximum area;
    - the BOOT net has a maximum routed length;
    - FB keeps a minimum clearance from SW;
    - there are no new DRC errors and no part has moved.
- **Starting states as task data.** A task may declare `setup.patch`: a reviewed patch applied to the fixture before the baseline commit. The task's manifest hash covers the patch. A patched task records its own baseline counts, measured the way the scorer measures them.
- **The starting states remove what would leak the answer.** For the parts being placed or the nets being routed, each patch removes:
  - their tracks, free vias and teardrops;
  - the GND stitching vias that trace the original switch-node route;
  - the ground-pour fills, whose cutouts mark old pad and track positions;
  - their coordinates and loop measurements in `docs/`.
- **A refill mode for verification.** A task may set `verification.refillZones`, so the scorer refills zones on its copy before DRC. copperhead 0.13.0 cannot refill zones, and stale fills both leak the old layout and raise false shorts.
- **Seven assertion types.**
  - `footprint_on_board`: the named footprints' pads lie inside the board outline.
  - `footprints_unmoved`: every footprint not exempted keeps its baseline position, rotation and side.
  - `pad_span_max`: the shortest tree of copper gaps joining a set of pads is at most a bound. This is the least conductor a route between them needs.
  - `net_path_width_min`: the widest copper path on a net between two pins is at least a width at its narrowest track.
  - `pad_loop_area_max`: the polygon through an ordered list of pad centres encloses at most a bound.
  - `net_copper_area_max`: a net's routed copper, excluding pad copper, is at most a bound.
  - `drc_rule_clean`: a named rule in the task's own KiCad DRC rules file raises no violation.
- **`erc_clean` and `drc_clean` evaluated.** Both were in the vocabulary but reported unimplemented. The routing task needs `drc_clean` to grade a fully routed board.
- **`suiteVersion` 0.3.0 → 0.4.0**, for the vocabulary, the setup mechanism and the refill mode.
- **The generator that writes the start patches**, `scripts/make-start-patch.ts`. Its output is committed data, and grading never runs it.

## Capabilities

### New Capabilities

<!-- none -->

### Modified Capabilities

- `model-benchmark`:
  - a task may start from a patched fixture, with its own recorded baseline;
  - verification may refill zones;
  - seven layout assertion types join the closed vocabulary, and strict ERC and DRC are evaluated;
  - layout starting states must not carry the answer;
  - layout thresholds must be calibrated on both sides and cite the guidance they quantify.

## Impact

- **Code.**
  - `scripts/lib/sandbox.ts` applies `setup.patch`.
  - `scripts/lib/verification.ts` gains the refill mode and the grading-rules overlay.
  - A new `scripts/lib/board.ts` holds footprint, outline, track and zone reading on copperhead's s-expression reader, plus the copper-area rasterizer.
  - A new `scripts/lib/ipcd356.ts` holds the pad-geometry export and parser.
  - Seven handlers go in `scripts/lib/assertions.ts`, plus real `erc_clean` and `drc_clean`.
  - `taskManifestHash` in `scripts/lib/record.ts` gains the extra task files.
- **Schema:** `schema/task.schema.json` (`setup.patch`, `baseline`, `verification`) and `schema/assertions.schema.json` (seven types, and an optional `severity` for `erc_clean` and `drc_clean`).
- **Docs:** STANDARD.md §2.1, §3.1 and §6, and the README and CLAUDE.md counts.
- **Data:** `tasks/do-tps5430-place-power-stage/` and `tasks/do-tps5430-route-power-stage/`, each with a `start.patch`. The routing task also gets a `grading.kicad_dru`. Plus `test/gold/` entries, the correct and bad layouts that calibrate the bounds in `test/layouts/`, and harness records under the new suite version.
- **No new dependency.** Copper area is rasterized in plain TypeScript, not computed with a polygon library.
- **Third-party material:** the datasheet's §7.4.1 and Figure 7-12 are cited for what each assertion quantifies, and never quoted or reproduced.
- **copperhead:** no new pin is needed. copperhead's open zone-refill work (#469, PR #494) would make the agent's own DRC match the scorer's, but the tasks don't depend on it. copperhead has no routing tool, so the routing task measures tracks a model writes into the board file itself. The task README says so.
- **Existing tasks:** their manifest hashes and grades are unchanged. The hash extension only adds files when they are present.

## Not in this change

- A routing capability in copperhead itself. The routing task is the baseline such a tool would be measured against.
- Layout from an empty board in `create` mode.
- Thermal grading: the D3 anode copper and U1's thermal vias.
- EMI and return-path grading beyond the loops above.
- Layout tasks on other fixtures.
