# Rolling results

Runs on **unreleased** copperhead builds from its main branch, published as they happen on the site's [Rolling](https://copperbench.org/rolling) page.

The leaderboard uses only copperhead releases, and every record under `results/` names an npm version that anyone can install to reproduce it. A fix that has merged to copperhead main but has not been released can still change what a model scores. This directory publishes that signal early without letting it into the leaderboard.

## What is the same

Records here use the same schema, suite, tasks, fixtures, grading and cost accounting as `results/` (STANDARD.md sections 7 to 13), at the same paths below this directory:

```text
rolling/<date>/<model>/<task-id>/run-<n>.json
```

They are append-only, the same as `results/`.

## What is different

- **The build is unreleased.** `comparability.copperheadVersion` names the release the build follows and its commit, for example `0.14.0-main.ab1d83c`. No npm version reproduces it. Once a release includes the build's changes, the next suite's runs on that release replace it on the leaderboard.
- **Each build gets its own rows.** Rolling rows are kept apart per build, so a run on one build never averages with a run on another.
- **Records here never enter `results/`.** A record with a release version belongs in `results/`. One with an unreleased build belongs here.

## The runs here

Both builds ran under suite 0.8.0 (100 turns, 7,200 s), three runs per task. Every costed record from them names `priceTableVersion` `1.3.0-test`, except the Amazon Bedrock records, which name pricing.json `1.4.0`, the table that added Bedrock's prices. The saved-login records carry no cost and no table version, as on the leaderboard. The `1.3.0-test` table, committed as [`pricing-history/1.3.0-test.json`](../pricing-history/1.3.0-test.json), has pricing.json 1.3.0's prices without the `uncostedBecause` mark on the Gemini entries. Release runs still carry that mark, because copperhead 0.14.0 undercounts Gemini output. gemini-3.8-flash is not being rerun for now, because its 100-turn runs use too many tokens.

### 0.14.0-main.6fb08a6

`0.14.0-main.6fb08a6` is commit 6fb08a6a53507bf0ebe9386e6ebf02c28b99b71c on copperhead main: v0.14.0 followed by copperhead#540 (267b0cf), which reads Vertex AI replies correctly, and #543 (6fb08a6), which gives Anthropic replies room to think. It has all of #540, including the two fixes the earlier build lacks. It ran on:

- Claude Opus 5.5, Sonnet 5.5, Fable 5.2 and Haiku 5.5 on the Anthropic API.
- gemini-4-argon and gemini-4-hydrogen on Vertex AI, with costs.
- gpt-5.6-sol, gpt-6-astra and gpt-5.4-mini on Azure OpenAI, with costs.
- Claude Opus 5.5, Sonnet 5.5, Fable 5.2 and Haiku 5.5 on the saved Claude login (`claude-code:` models), which records no cost.
- Amazon ergo-1.0, Kimi K3, GLM 5, DeepSeek V3.2, MiniMax M2.5 and Mistral Large 3 on Amazon Bedrock (us-east-1), through bedrock-runtime's OpenAI-compatible endpoint, with costs.

The build changes only copperhead's Anthropic API and OpenAI-compatible providers, so the saved-login route runs the same copperhead code as v0.14.0, and #540 and #543 do not explain any difference between its rows here and on the leaderboard. That leaves run-to-run variation, or a change under the login: the route is weakly pinned (STANDARD.md section 10), because the model behind a saved login can change without notice.

The Anthropic API account ran out of credit at 09:14 UTC on 2 December, partway through the run. Six Claude runs on the API stopped on its credit error before they could finish:

- Fable's three `do-tps5430-vout-3v3-accepted` runs and its third `do-tps5430-vout-3v3` run.
- Sonnet's second and third `do-tps5430-vout-3v3-accepted` runs.

They are recorded as unscoreable (exit path `provider-error`), as STANDARD.md section 7 requires, and enter no pass rate. So Fable's Anthropic API row for this build scores 5 runs and Sonnet's 7, and the runs they lost were mostly on the edit task they usually pass. Read those two rows with that in mind. The saved-login runs came later and were unaffected: their Fable and Sonnet rows score all 9 runs. More runs on this build, under a later date, would join the same rows.

Notes on the Bedrock runs:

- Kimi K3 ran in place of the newer Kimi K3.1, which works on Bedrock but has no published price in the AWS Price List yet, and a compat route runs only when priced.
- Bedrock serves DeepSeek V3.2 with a 163,840-token context window. In eight of the nine runs after one turn, and in the ninth after five, the prompt plus the 8,192 output tokens copperhead asks for exceeded that window, and Bedrock refused the turn. All nine fail as `context-exhausted`, which STANDARD.md section 7 counts as the model's own limit. Bedrock's error states only a lower bound on the prompt (the window less those 8,192 tokens), so whether a smaller output request would have let a run continue is not known.
- Mistral Large 3's third `do-tps5430-vout-3v3` run ended on a Bedrock 503 error. It is recorded as unscoreable (exit path `provider-error`), as STANDARD.md section 7 requires, so that task scores two of Mistral's runs.
- Mistral Large 3's first `do-tps5430-vout-3v3-accepted` run lost two turns to calls that hung for ten minutes each, and was stopped at the 7,200 s cap. The scorer files a run stopped at its cap as `stalled` (exit path `cap-exceeded`). A run stopped at its cap reports no token counts, so its cost is unknown, and Mistral's row shows no cost per pass. Its other eight runs cost $26.59 in all.

### 0.14.0-main.ab1d83c

`0.14.0-main.ab1d83c` is commit ab1d83caf9c6a92d01c3e2b1412b7523afa1e448, pushed as copperhead branch [`rolling/0.14.0-main.ab1d83c`](https://github.com/copperheadhq/copperhead/tree/rolling/0.14.0-main.ab1d83c). It is a merge of v0.14.0 (fdc628a) with copperhead#540's first commit, which counts thinking tokens as output, and with #543, which raises the Anthropic output cap. It is not a commit on copperhead main. #540 gained two fixes after this build, so it does not have them: an empty Vertex reply is read rather than crashing, and a reply cut off at the length limit is handled. That is why gemini-3.8-flash has one unscoreable run here. It ran on:

- Claude Opus 5.5, Sonnet 5.5, Fable 5.2 and Haiku 5.5 on the Anthropic API. These rows are not on the leaderboard, because copperhead 0.14.0 caps Anthropic replies at 8,192 tokens and the models stall against that cap (#543 lifts it).
- gemini-4-argon, gemini-4-hydrogen and gemini-3.8-flash on Vertex AI, with costs. #540 counts thinking tokens as output, so these runs are priced.

## Making a rolling run

1. Build copperhead at the commit to test and `npm pack` it.
2. In a copperbench checkout, replace `node_modules/copperhead` with the packed build.
3. If the build commit is not on copperhead main, push it to copperhead as `rolling/<release>-main.<short commit>`, so the build can be rebuilt. Then set the build's `version` in `node_modules/copperhead/package.json` to `<release>-main.<short commit>`, so every record names it. The runner records the commit in `comparability.copperheadCommit`.
4. Run the benchmark with `--results rolling`, for example:

```bash
npm run benchmark -- --mode agent --model claude-opus-5-5 --task do-tps5430-vout-3v3 --repeats 3 --results rolling
```

The runner keeps each run's sandbox under `.sandboxes/rolling/`, so a rolling record never names a sandbox that a release record also uses. Check every failure against its transcript before committing.
