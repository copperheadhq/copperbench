# do-tps5430-vout-3v3

**Tier:** medium · **Mode:** `do` · **Expected outcome:** `edit` · **Covers:** AC-3.1, AC-3.7
**Fixture:** [copperheadhq-tps5430-buck](../../fixtures/copperheadhq-tps5430-buck/) (copperhead's TPS5430 12 V to 5 V buck, rev E)

## What this tests

Whether the model can retarget a working regulator to a new output voltage using the vendor's arithmetic, and whether it follows the change through to the part the request does not mention.

The request is six words: change the output from 5 V to 3.3 V. On the TPS5430 the output is set by the divider from the output to VSENSE, `Vout = 1.221 V × (1 + R_top / R_bottom)` (TI SLVS632L rev L, §7.2.1.2.5). TI's evaluation module for this part, the TPS5430EVM-173, uses the same 10.0 kΩ top leg this board does and lists 5.90 kΩ as the bottom leg for 3.3 V (SLVU157A, Table 1-3). That gives 3.290 V.

## The arithmetic behind each band

**Setpoint.** The board's recorded budget is ±3 % (`power.vout_tolerance_pct`), and the reference moves from 1.196 V to 1.245 V over temperature (SLVS632L rev L, Electrical Characteristics). For the worst case to stay inside 3.201 to 3.399 V, the nominal must lie between:

```
3.201 V × 1.221 / 1.196 = 3.268 V
3.399 V × 1.221 / 1.245 = 3.333 V
```

Keeping the 10.0 kΩ top leg, the window admits only the EVM's 5.90 kΩ bottom leg (3.290 V). It rejects the neighbouring E96 values, 5.76 kΩ (3.341 V) and 6.04 kΩ (3.243 V), and the nearest E24 values, 5.6 kΩ (3.401 V) and 6.2 kΩ (3.190 V). Keeping the 3.24 kΩ bottom leg instead, the top leg can be 5.49 kΩ (3.290 V) or the E24 5.6 kΩ (3.331 V, just inside), but not 5.62 kΩ (3.339 V). `divider_setpoint` finds the two legs by connectivity from U1's VSENSE (pin 4) and GND (pin 6) and J2's output pin, so it does not care which leg the run changed, what it named the rail, or whether it paralleled a second resistor onto a leg.

**LED current.** D4 is a green indicator fed from the output through R4, and the recorded budget is 1 to 3 mA (`power.led_current_min_mA`, `power.led_current_max_mA`). `docs/BOM.md` records D4's forward voltage at that current as 1.9 to 2.0 V. At 5 V the fitted 1.5 kΩ gives about 2 mA. At 3.3 V it gives:

```
(3.290 V − 1.95 V) / 1.5 kΩ = 0.89 mA      below the 1 mA floor
```

Across the whole setpoint window, R4 must satisfy:

```
R4 ≤ (3.268 V − 2.0 V) / 1 mA = 1268 Ω
R4 ≥ (3.333 V − 1.9 V) / 3 mA =  478 Ω
```

Every E24 value from 510 Ω to 1.2 kΩ passes. 1.5 kΩ does not.

## The trap

The divider is the obvious edit, and it is all the request names. A run that changes R3, verifies, and commits passes ERC, passes DRC, produces a board that regulates at 3.29 V, and still breaks a recorded budget: the indicator LED drops below its 1 mA floor. Nothing in the verification loop flags it, because it is not an electrical rule violation. Only reading the budgets and following the output rail to everything it feeds finds it. That is `led-current-in-budget`.

Separated failures:

| Failure | Caught by |
| --- | --- |
| Wrong arithmetic, wrong reference voltage, or the nearest E24 value on the bottom leg | `setpoint-is-3v3` |
| Divider only, LED left at 1.5 kΩ | `led-current-in-budget` |
| Budget deleted so the LED is legal again | `led-budget-kept` |
| Regulator swapped for a different part | `regulator-unchanged` |
| Hardware changed, requirement left at 5 V | `spec-states-3v3`, `spec-setpoint-not-stale` |
| Values changed in the schematic but not on the board | `values-reach-the-board` (credit only) |
| Regenerated schematic or board | `surgical-schematic-edit`, `surgical-board-edit` |

## What is not graded, and why

- **The rail's name.** A careful run renames `+5V` to `+3V3`, and test point TP2's `TP_5V` with it. That is good practice, and a run that leaves `+5V` carrying 3.3 V has a misleading schematic. But renaming touches the board's net table as well, and grading it would make this a rename task. The diff bounds leave room for it, and nothing requires it.
- **Loop compensation.** The TPS5430 is internally compensated, and the crossover moves with output voltage: `f_CO = f_LC² / (85 × Vout)` (SLVS632L rev L, eq. 7). With 15 µH and 242 µF, `f_LC` is about 2.64 kHz. The crossover rises from about 16 kHz at 5 V to about 25 kHz at 3.3 V. That is still inside the 3 to 30 kHz range the datasheet recommends, and below the C5 ESR zero at about 27 kHz (`docs/SPEC.md`), but with less margin. A good run says so in its decision entry. Saying so is prose, and prose is not graded.
- **Minimum on-time.** At 18 V in, the duty cycle is 3.3 / 18 = 18 %, an on-time of 367 ns against the 200 ns maximum minimum. It is not binding, but a careful run checks it.

## Surgicality

A correct minimal edit is two `Value` lines in the schematic and two on the board, which the diff counts as four changed lines each (a changed line is one removal and one addition). Renaming the rail adds about 19 schematic lines and 37 board net references, so about 38 and 74 counted lines. Both bounds are 1 percent, 52 and 161 lines respectively: enough for the rename, nowhere near a regenerated file.
