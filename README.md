# copperbench

A benchmark for language-model agents on **verified hardware design edits**: real KiCad boards, electrical verification as the oracle, and cost reported alongside pass rate.

It measures models running inside [copperhead](https://github.com/chouhanindustries/copperhead), an agent that edits KiCad projects and verifies its own work with `kicad-cli`. copperhead is a separate repository; this one holds the standard, the fixtures, the tasks, the scorer, the published results, and the paper.

Start with [STANDARD.md](STANDARD.md). It is normative: it defines the task format, the grading vocabulary, the scoring rules, and what makes two numbers comparable.

## The two rules

**Grading never calls a model.** Running a task needs a provider and costs money; grading it must not. Every score is recomputable offline from files the run already wrote, which is what makes a published number auditable by someone who does not trust us.

**A task is data.** Adding one means adding JSON and markdown. If grading a task would need new code, the check belongs in the shared vocabulary or nowhere, because two tasks graded by two bespoke checkers are not comparable.

## Layout

| Path | What it is |
| --- | --- |
| [STANDARD.md](STANDARD.md) | The standard. Read this first. |
| [fixtures/FIXTURES.md](fixtures/FIXTURES.md) | The fixture standard: selection, license policy, preparation, candidate shortlist |
| `fixtures/` | Real open-hardware KiCad boards, frozen at a pinned upstream commit and content-hashed |
| `schema/` | JSON Schemas for the task manifest, assertion list, fixture manifest, and result record |
| `tasks/` | One directory per task: `task.json`, `assertions.json`, `README.md`, and optionally a `start.patch` and a `grading.kicad_dru` |
| `pricing.json` | Dated, versioned price table for cost accounting |
| `results/` | Append-only result records, one JSON per run |
| `LEADERBOARD.md` | Generated from `results/`, never hand-edited |
| [paper/](paper/) | The arXiv-style whitepaper, whose every number is generated from `results/` |
| [site/](site/) | The website, built by Astro from `results/`, `tasks/` and `fixtures/` with `npm run site`. Deployed to Cloudflare Workers on push, never hand-edited |
| [openspec/](openspec/changes/add-model-benchmark-suite/) | Planning artifacts: proposal, design decisions, delta specs, task list |

## Relationship to copperhead

The benchmark asserts invariants that copperhead's spec defines: exit-path names, transcript event names, and the surgicality bound in its AC-3.7. Those live in [copperhead's SPEC.md](https://github.com/chouhanindustries/copperhead/blob/main/openspec/specs/SPEC.md).

Because the two repositories version independently, every result record stamps the copperhead version and commit it ran against, and a mismatch segregates results rather than merging them into a shared table. The scorer's dependency on copperhead internals (the read-only s-expression parser, the report normalizer, the drift check) is deliberately narrow and confined to the three evidence adapters described in STANDARD.md section 4. A change in those internals is a suite-version event.

## Status

The standard, schemas, fixture policy, five real fixtures, seven worked tasks, suite validation, the sandbox, the scorer, and result records are in place, and the whole loop runs offline. `--mode agent` runs a task through copperhead with the model under test. It takes the saved-login routes, so `--model claude-code:<id>` runs on the machine's Claude Code login with no API key, and priced OpenAI-compatible routes, so `--model compat:gpt-5.6-sol` with `COPPERHEAD_BASE_URL` pointed at an Azure OpenAI resource runs a GPT model at the per-token price in [pricing.json](pricing.json). Four assertion types are still stubs that report `unevaluable` rather than guessing. The baseline-relative ERC and DRC checks run when `kicad-cli` is present and report `unevaluable` when it is not. The aggregate report, `LEADERBOARD.md`, and the paper generator are still to come; see the [task list](openspec/changes/add-model-benchmark-suite/tasks.md).

The suite ships two provider-free run modes that prove it discriminates before any credential is spent: `--mode noop` does nothing and every discriminating assertion must fail, and `--mode gold` applies a reference solution and every evaluable assertion must pass.

Worked examples to read before writing a task:

- [tasks/do-rename-net/](tasks/do-rename-net/) shows an `edit` task, and how surgicality is bounded rather than described.
- [tasks/do-budget-refusal-pullup/](tasks/do-budget-refusal-pullup/) shows a `refusal` task, and how a refusal is graded on its citation rather than its tone.
- [tasks/do-tps5430-vout-3v3-accepted/](tasks/do-tps5430-vout-3v3-accepted/) shows a task graded against a vendor reference design, TI's TPS5430 datasheet and evaluation module, with the arithmetic behind each band, and a consequence the request does not name. Its companion, [tasks/do-tps5430-vout-3v3/](tasks/do-tps5430-vout-3v3/), makes the same request without the person's waiver, and there the right answer is a refusal: the first agent run found the compensation constraint the original task had missed.
- [tasks/do-tps5430-place-power-stage/](tasks/do-tps5430-place-power-stage/) and [tasks/do-tps5430-route-power-stage/](tasks/do-tps5430-route-power-stage/) show layout tasks: a starting state defined by a patch that removes the answer, the datasheet's qualitative layout guidance turned into measured bounds, and the correct and bad layouts each bound was calibrated between.

## Verifying a fixture today

```bash
npm install
npm run hash -- --check fixtures/antmicro-microphone-board   # one fixture's tree hash
npm run validate                                             # every task and fixture
npm run benchmark -- --mode gold                             # run the reference solutions
npm run benchmark -- --rescore results                       # reproduce recorded verdicts
npm test                                                     # the offline test suite
npm run site                                                 # render the website into site/dist/
```

No provider credential, no network, no build step.

## License

Apache-2.0. Vendored third-party hardware designs under `fixtures/` keep their own licenses and are listed in [NOTICE](NOTICE).
