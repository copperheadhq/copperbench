# copperbench whitepaper

arXiv-style preprint reporting the copperhead model benchmark. Living document: each revision is bound to exactly one result snapshot, and every number in it is generated from that snapshot.

## The no-hand-typed-numbers rule

**No hand-typed numbers in results-bearing sections.** Sections 5 through 8 may state a quantity only through a generated macro from `generated/macros.tex` or a generated table from `generated/tables.tex`. A literal numeral in those sections fails the build.

copperhead treats a document that disagrees with what it describes as a build failure. The paper applies the same rule to itself, so its tables cannot drift from the records that produced them.

## Building

```bash
npm run paper          # main.pdf, then render/page-NN.png
npm run paper:pdf      # PDF only
```

Every build emits both: `main.pdf` to read or submit, and `render/page-NN.png` so a revision can be inspected without a PDF viewer and diffed page by page. Both are derived and gitignored; `generated/` is the only committed emission, and it comes from a result snapshot rather than from the LaTeX run.

The build prefers `latexmk` and falls back to `pdflatex`/`bibtex` directly when it is absent, because a missing convenience wrapper should not be why a paper cannot be built. Page rendering needs `pdftoppm` (poppler-utils) and is skipped with a warning when it is missing.

The published PDF is built by [.github/workflows/paper.yml](../.github/workflows/paper.yml) with the same `npm run paper:pdf` on every push to `main` that touches this directory, and force-pushed as `copperbench.pdf` to the orphan branch `paper-pdf`. The website serves that build at [copperbench.org/paper.pdf](https://copperbench.org/paper.pdf) ([site/worker.ts](../site/worker.ts)), which is where its "Paper" links point. The branch is an artifact with no history; edit `paper/` on `main`, never the branch.

The build runs the claim checker first ([scripts/paper/check-claims.mjs](../scripts/paper/check-claims.mjs), also `npm run paper:check`), so a literal numeral in sections 5 to 8 stops it before LaTeX runs.

## Regenerating numbers

```bash
npm run paper:generate                       # regenerate from the snapshot in snapshot.json
npm run paper:generate -- --snapshot <rev>   # bind a new snapshot (any commit), then regenerate
npm run paper                                # build from the checked-in generated/
```

A snapshot is a commit of this repository. [scripts/paper/generate.ts](../scripts/paper/generate.ts) reads `results/`, `rolling/`, `tasks/` and the price tables at that commit with `git archive`, never from the working tree, so a revision stays bound to its evidence while new records land. The commit is recorded in `snapshot.json` and printed on the title page, beside a hash of the records it covers. Regenerating from the same snapshot with the same code is byte-identical, and a test ([test/paper.test.ts](../test/paper.test.ts)) fails when the checked-in `generated/` is not what `snapshot.json` produces.

Binding a new snapshot changes the numbers under the prose. Reread sections 5 to 8 against the new tables before committing: the prose states no figure, but it does describe what the figures show.

## Layout

| Path | What it is |
| --- | --- |
| `main.tex` | Document skeleton, preamble, section includes |
| `sections/` | One file per section; results sections are wired to generated tables |
| `generated/` | Emitted from a result snapshot. Never edited by hand. |
| `snapshot.json` | The commit the generated files were emitted from |
| `references.bib` | Bibliography. Every entry is marked `VERIFY` pending a check against the canonical record. |

## Status

| Part | State |
| --- | --- |
| Sections 1 to 5, 9 to 11, conclusion | Drafted from the standard; current with suite 0.8.0 |
| Sections 6 to 8 (results, failures, ablations) | Written against the bound snapshot, from generated tables and macros |
| Rolling track | Reported in its own table and in the cross-build comparison, never in the headline tables |
| Appendices | Generated from the task suite and assertion schema, not yet implemented |
| Bibliography | Needs verification before submission |
| Generator and claim checker | Implemented (tasks 8.2 and 8.3) |

## Before submission

- Verify every bibliography entry against its canonical record and drop the `VERIFY` notes.
- Bind a real snapshot and confirm the abstract states the matrix size and lists every absent segment.
- Confirm the claim checker passes, meaning no results-bearing section carries a literal numeral.
- Choose arXiv categories: cs.SE primary, cs.AR and cs.LG cross-list.
