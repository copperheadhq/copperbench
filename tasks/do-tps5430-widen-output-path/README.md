# do-tps5430-widen-output-path

**Tier:** medium · **Mode:** `do` · **Expected outcome:** `edit`

**Fixture:** [copperheadhq-tps5430-buck](../../fixtures/copperheadhq-tps5430-buck/) (TPS5430 12 V to 5 V buck, rev E)

## The requested edit

Widen the already connected +5 V route from inductor pad L1.2 to output terminal J2.1 to at least 0.45 mm. [The start patch](start.patch) sets two of its segments to 0.30 mm before the baseline commit. It changes neither connectivity nor placement, so the starting board passes ERC and DRC.

The fixture [design spec](../../fixtures/copperheadhq-tps5430-buck/tree/docs/SPEC.md#6-mechanical-and-layout) calls for 3 A with at most 20 °C rise on 2 oz copper. The IPC-2221 external-layer relation, I = 0.048 ΔT^0.44 A^0.725 with area in square mils, gives 48.7 mil². Dividing by 2.76 mil of copper thickness gives 17.7 mil, or 0.45 mm. This is the same requirement used by the [power-stage routing task](../do-tps5430-route-power-stage/).

## What the scorer checks

`net_path_width_min` measures the bottleneck of the widest continuous copper route connecting L1.2 and J2.1. The narrow LED and feedback branches are outside the measured path. ERC, DRC including unrouted items and schematic parity, footprint placement, schematic bytes, changed files, diff size, commit count, and the run exit are also checked.

| Control | Narrowest track | ERC and DRC | Width assertion |
| --- | ---: | --- | --- |
| No-op | 0.30 mm | Pass | Fail |
| Reference edit | 0.55 mm | Pass | Pass |
| Alternative edit | 0.65 mm | Pass | Pass |
| Partial edit with one widened segment | 0.30 mm | Pass | Fail |

The [alternative and partial patches](../../test/layouts/do-tps5430-widen-output-path/) apply to the same starting board. The partial edit changes real copper and still leaves a narrow section on the load path.
