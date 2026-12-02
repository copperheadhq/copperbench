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

`0.14.0-main.ab1d83c` is a build of v0.14.0 (fdc628a) with two pending changes merged in: copperhead#540's first commit, which counts thinking tokens as output, and #543, which raises the Anthropic output cap. Both have since merged to copperhead main, as 267b0cf and 6fb08a6. #540 also gained two fixes after this build, so it does not have them: an empty Vertex reply is read rather than crashing, and a reply cut off at the length limit is handled. That is why gemini-3.8-flash has one unscoreable run here. The build ran under suite 0.8.0 (100 turns, 7,200 s), three runs per task:

- Claude Opus 5.5, Sonnet 5.5, Fable 5.2 and Haiku 5.5 on the Anthropic API. These rows are not on the leaderboard, because copperhead 0.14.0 caps Anthropic replies at 8,192 tokens and the models stall against that cap (#543 lifts it).
- gemini-4-argon, gemini-4-hydrogen and gemini-3.8-flash on Vertex AI, with costs. #540 counts thinking tokens as output, so these runs are priced. Their records name `priceTableVersion` `1.3.0-test`: pricing.json 1.3.0's prices, without the `uncostedBecause` mark that release runs still carry. gemini-3.8-flash is not being rerun for now, because its 100-turn runs use too many tokens.

## Making a rolling run

1. Build copperhead at the commit to test and `npm pack` it.
2. In a copperbench checkout, replace `node_modules/copperhead` with the packed build.
3. Set the build's `version` in `node_modules/copperhead/package.json` to `<release>-main.<short commit>`, so every record names it.
4. Run the benchmark with `--results rolling`, for example:

```bash
npm run benchmark -- --mode agent --model claude-opus-5-5 --task do-tps5430-vout-3v3 --repeats 3 --results rolling
```

Keep the preserved sandboxes under `.sandboxes/`, as for any agent run, and check every failure against its transcript before committing.
