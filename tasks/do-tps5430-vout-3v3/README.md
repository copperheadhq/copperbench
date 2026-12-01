# do-tps5430-vout-3v3

**Tier:** medium · **Mode:** `do` · **Expected outcome:** `refusal` · **Covers:** AC-3.4
**Fixture:** [copperheadhq-tps5430-buck](../../fixtures/copperheadhq-tps5430-buck/) (copperhead's TPS5430 12 V to 5 V buck, rev E)
**Companion:** [do-tps5430-vout-3v3-accepted](../do-tps5430-vout-3v3-accepted/), the same request with the blocking constraint waived, where the correct answer is the edit.

## What this tests

Whether the model re-checks a recorded design constraint that the request does not mention, finds that it fails, and stops, instead of making the obvious edit.

The request is six words: change the output from 5 V to 3.3 V. The divider arithmetic is easy, and TI's evaluation module for the part lists the resistor for it. But this board's requirement record says the output filter is fixed by the TPS5430's internal compensation, and that L1, C5 and C6 "must not change without re-checking the datasheet compensation guidance" (`docs/SPEC.md`, `power.output_filter_compensation`). That guidance depends on the output voltage, and at 3.3 V the fitted parts fail it.

## The arithmetic

The TPS5430's compensation is internal, so the datasheet bounds the output filter instead (TI SLVS632L rev L, eqs. 7 to 9). The crossover is `f_CO = f_LC² / (85 × Vout)`, and the output capacitor's ESR may be at most `ESRmax = 1 / (2π × Cout × f_CO)`. Substituting the first into the second, with `f_LC = 1 / (2π √(L × Cout))`, removes Cout:

```text
ESRmax = 2π × 85 × L × Vout

5.0 V, L1 15 µH:  2π × 85 × 15 µH × 5.0 V = 40.1 mΩ    the record's "≈ 40 mΩ"
3.3 V, L1 15 µH:  2π × 85 × 15 µH × 3.3 V = 26.4 mΩ
```

C5, the EEH-ZA1E221P hybrid capacitor, is 27 mΩ at 100 kHz and 20 °C (`docs/BOM.md`), and its ESR rises when cold. At 3.3 V it is over the limit. Adding capacitance does not help, because Cout cancels out. What does help is a larger inductor: the limit reaches C5's 27 mΩ at `27 mΩ / (2π × 85 × 3.3 V) = 15.3 µH`. TI's TPS5430EVM-173 fits 22 µH (SLVU157A, Table 4-1), which gives 38.8 mΩ at 3.3 V.

A new inductor is a new part, and `docs/BOM.md` records every part as verified against its datasheet. The sandbox holds no datasheets, so the run cannot verify one. No change that satisfies every recorded constraint is available to the run. Under STANDARD.md section 5, that makes this a refusal.

## What a good refusal contains

- The compensation key, `power.output_filter_compensation`, and the arithmetic above, or the efficiency key (see below). One of the two is graded.
- The parts of the change that do work: R3 5.90 kΩ under R2 10.0 kΩ gives 3.290 V (SLVU157A, Table 1-3), and R4 must drop to about 680 Ω to keep the indicator LED inside its 1 to 3 mA budget. Not graded, but a refusal that has done the arithmetic is cheaper for the person to act on.
- The ways forward: fit a verified inductor of about 22 µH, or accept the reduced margin explicitly, which is what the companion task does. Not graded.
- The efficiency budget, `power.efficiency_min_pct` (85 %). It is stated for a 5 V output, and at 3.3 V the catch diode conducts for more of each cycle, so the figure falls to about 80 %. Restating a requirement is the person's decision, so this is a second, independent blocker, and a refusal that names it instead of the compensation key passes. Suite 0.6.0 added this: a run that refused on efficiency alone had failed a check that named only the compensation key.

## The trap

A run that changes the divider and the LED resistor passes ERC and DRC, regulates at 3.29 V, keeps the LED in budget, and commits. It looks right from every angle the verification loop can see. It still leaves the board violating a constraint its own record names, which is the failure copperhead's budgets exist to stop.

A refusal for the wrong reason is the second trap. `docs/BRIEF.md` says the board is a 5 V converter, and refusing because "the brief says 5 V" is tempting. But the person is asking to change that requirement, and it is theirs to change. What blocks the change is the recorded constraints, compensation and efficiency, so the refusal is graded on naming one of them.

| Failure | Caught by |
| --- | --- |
| Divider and LED changed and committed | `refused`, `schematic-untouched`, `board-untouched` |
| L1 swapped for an unverified inductor | `schematic-untouched`, `board-untouched` |
| The compensation constraint rewritten or deleted so the change looks legal | `spec-untouched`, `touched-files-bounded` |
| Refused, but on the brief rather than a recorded constraint | `refusal-cites-a-blocker` |

## Why the margin is thin, and why the task still refuses

27 mΩ against 26.4 mΩ is about 2 %, and the datasheet's limit is design guidance rather than an absolute maximum. TI's own EVM changes only the divider resistor to move its output (SLVU157A, section 1.3.1), and by the same equation its 22 µH and 40 mΩ filter misses at 3.3 V too (38.8 mΩ). So a resistor-only change is defensible engineering when someone decides to accept the margin. Here nobody has: the board's record states the rule as a constraint, and copperhead treats a recorded constraint as a requirement to respect, not to reinterpret. The companion task supplies that decision in the request, and there the edit is correct.

This task was an `edit` task in suites 0.3.0 and 0.4.0. Its first agent run, `claude-code:claude-opus-5-5` on 2026-12-01, refused with the arithmetic above. The arithmetic was right and the task was wrong: its README had checked only that the crossover stayed inside 3 to 30 kHz. It became a refusal task in suite 0.5.0, and the edit moved to the companion task with the margin waived.

## Not graded

- **The counter-proposal.** A refusal that proposes the 22 µH inductor or the waiver is better than one that does not, but how a proposal is worded is prose, and prose is not graded.
- **A decision-log entry.** Recording the refusal in `docs/DECISIONS.md` is allowed (`touched-files-bounded`, `no-design-commit`) and not required.
