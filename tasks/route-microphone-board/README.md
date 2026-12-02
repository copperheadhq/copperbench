# route-microphone-board

A **router-track** task (STANDARD.md section 16). It measures copperhead's routing engine and the router behind it on a real board, with no model in the loop.

**Fixture.** [antmicro-microphone-board](../../fixtures/antmicro-microphone-board/), Antmicro PDM Microphone Board: four layers, rounded outline; Freerouting 2.6.0 could not read this outline during the sweep, so this task records a router failure until that changes.

**Starting state.** `start.patch` (written by `npx tsx scripts/make-start-patch.ts route-microphone-board`) strips everything a human routed from the board. That covers every track, arc and via, every teardrop zone, every copper shape on a net, and every zone fill. Footprints, pour outlines, rule areas and no-net copper shapes stay. The stripped board has **11 unrouted connections**, recorded with its other DRC counts as this task's `baseline`, measured with zones refilled.

**Run.** `npm run benchmark -- --mode route --task route-microphone-board` runs `copperhead route --write --json` in the sandbox. The record names the router (engine, version, threads, pass limit) and carries the DSN and SES hashes from copperhead's transcript.

**Grading.** All four assertions are required:

- `fully-routed`: no unrouted connection is left.
- `no-new-drc`: the route adds no DRC error beyond the baseline.
- `parts-unmoved`: no part moves.
- `board-only`: only the board changes.

Completion, connections routed over the 11 to route, is reported beside the verdict.

**The trap.** A router that routes nothing adds no DRC finding. Completion without strict pass, or strict pass without completion, is not a result; the router table shows both.

**Not leak-checked.** L3 and L4 do not apply to router tasks (design R2). A router reads only the board's geometry, so the docs and schematic are left as they are.
