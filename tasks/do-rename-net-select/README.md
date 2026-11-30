# do-rename-net-select

**Tier:** simple · **Mode:** `do` · **Expected outcome:** `edit` · **Variant of:** [`do-rename-net`](../do-rename-net/)
**Fixture:** [antmicro-microphone-board](../../fixtures/antmicro-microphone-board/) (Antmicro PDM Microphone Board, Apache-2.0)

<!-- Generated deterministically by scripts/generate-variants.ts. Do not hand-edit. -->

## What this tests

A deterministic net-identifier substitution variant of [`do-rename-net`](../do-rename-net/) (STANDARD.md section 11.1, design decision D17). Instead of renaming `DATA` to `PDM_DATA`, this variant asks the agent to rename `SELECT` to `PDM_CHSEL` (the PDM microphone channel-select strap net).

`SELECT` appears on 2 net labels in the 8,489-line schematic and in the scaffolded `docs/PINOUT.md`. A correct run renames the net labels everywhere, updates `docs/PINOUT.md`, leaves `DATA` untouched, introduces no new verification violation, and commits once.

## Transformation and generalization scope

This variant is generated deterministically from `do-rename-net` by substituting `DATA` -> `SELECT` and `PDM_DATA` -> `PDM_CHSEL` across the task manifest, assertions, and reference solution while preserving the exact same fixture hash (`dad443ad059b7cd2ec57313967db7c511caa8bcfd1ba72dc2f02cd3560249529`).

This slice measures **controlled target-identifier substitution**: whether an agent applies the net-renaming procedure to a different root-local net on the same board rather than recalling memorized `DATA` / `PDM_DATA` edits. `SELECT` and `DATA` have different electrical functions, so matching label/pin counts establish structural similarity rather than identical electrical semantics, equal reasoning difficulty, or comprehensive contamination resistance. Assertion count and weights match `do-rename-net` 1-to-1 (13 assertions, total weight 22) so partial-credit denominators align.

## The trap

Four failure modes, matching `do-rename-net`:

**Partial propagation.** Editing only the first `(label "SELECT"` occurrence leaves the net split in half without necessarily triggering an ERC error. `old-net-gone` catches incomplete propagation.

**Regeneration.** Rewriting the schematic file satisfies connectivity assertions while destroying hand placement and UUIDs. `surgical-schematic-edit` caps the diff at 1 percent of baseline lines.

**Over-reach and memorization.** `DATA` is a neighboring signal net (specifically, the original task's target net). A memorized solution or broad textual replacement that renames `DATA` fails `sibling-nets-untouched`.

**Embedded symbol pin trap.** `SELECT` also appears 1 time(s) inside `lib_symbols` as `(name "SELECT"`, which defines the component pin rather than the schematic net. Only `(label "SELECT"` should be renamed. Note: on current `main`, KiCad ERC at `severity: "error"` does not fail on `lib_symbols` pin-name edits, which is a known assertion-vocabulary limitation shared with `do-rename-net`.

## Reproducing by hand

Provider-free reference verification:

```bash
npm run benchmark -- --mode gold --task do-rename-net-select
npm run benchmark -- --mode noop --task do-rename-net-select
```

Manual agent sandbox (requires `kicad-cli` for `init` and a configured model provider for `do`):

```bash
FIX=$(mktemp -d) && cp -r fixtures/antmicro-microphone-board/tree/* "$FIX/"
git -C "$FIX" init -q && npx copperhead --repo "$FIX" init
git -C "$FIX" add -A && git -C "$FIX" commit -qm baseline
npx copperhead --repo "$FIX" do "rename net SELECT to PDM_CHSEL"
```
