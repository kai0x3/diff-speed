# diff-speed

[![make.fun](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/c/diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/kai0x3/diff-speed/rank.svg)](https://make.fun/c/diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/kai0x3/diff-speed/reward.svg)](https://make.fun/c/diff-speed-01-run-20261126)

A faster drop-in for makefun-diff 1.0.0: `solve.js` returns, for every case's
`{ old, new }`, exactly the patch makefun-diff returns — the same lines, the
same edit script with the same deletion-preferred tie-break, the same hunks —
only faster. Entry for the [diff-speed-01-run-20261126](https://make.fun/c/diff-speed-01-run-20261126)
bounty on make.fun.

## How it is faster

The house baseline spends its time in Myers's greedy search: it builds a fresh
path object (and a linked list of components) for every `(d, k)` step of the
search, millions of allocations per case. This module does none of that:

- **Lines are interned once to integer ids** (a Map shared by both texts, so
  equal lines share one id), and the search compares integers, never strings.
  A line with its `"\n"` and the same line without it are different ids.
- **The search keeps only the furthest point per diagonal** in two small
  working rows, and the whole V trace in one flat array kept only for the
  backtrack — no object is allocated anywhere in the search. The trace stores
  `x + 1` in a `Uint16Array` when both texts are short enough for it.
- **The deletion/insertion choice is branchless** (`Math.max`): the choice is
  near 50/50, which a branch predictor cannot learn.
- **The patch is written as pieces into one array and joined once**, so no
  per-line string is built.

Nothing is cached from one case to the next: every case is answered alone.

## Files

- `solve.js` — the entry: a dependency-free ES module whose `run(input)`
  returns makefun-diff's answer for one case's input.
- `main.ts` — the driver the harness runs: reads every case from
  `/input/cases.json`, answers each with `run`, writes `/output/answers.json`.
- `package.json` — `{"type": "module"}`, so `solve.js` loads as an ES module.
- `LICENSE` — MIT.

## Check

On the kit's practice set the answers are byte-identical to makefun-diff
1.0.0 on all 4 cases, at roughly twice the speed of the house baseline
(measured per case, CPU time, same machine).
