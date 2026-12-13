# agent-test-mutants

[![ci](https://github.com/fullstack-school/agent-test-mutants/actions/workflows/ci.yml/badge.svg)](https://github.com/fullstack-school/agent-test-mutants/actions/workflows/ci.yml) [![Node 24.7+](https://img.shields.io/badge/node-24.7%2B-2f6f4f)](https://nodejs.org) [![Article](https://img.shields.io/badge/article-fullstack.school-2f6f4f)](https://fullstack.school/mutation-testing-claude-code/) [![Open in Codespaces](https://img.shields.io/badge/open_in-Codespaces-24292f?logo=github&logoColor=white)](https://codespaces.new/fullstack-school/agent-test-mutants)

Three test suites Claude Code wrote for one small orders API, scored with Stryker mutation testing beside their line and branch coverage, before and after one round of asking it to kill the survivors.

<!-- run compare -->
```console
$ node scripts/measure.mjs suites/run-3 suites/run-3-killed
suite         tests   lines  branches  survived    score   floor 95%
run-3            52   99.0%     95.4% 11 of 189    94.2%   FAIL
run-3-killed     57  100.0%     98.9%  3 of 189    98.4%   pass
```

## What it shows

Read the write-up: [Do Claude Code's tests catch bugs?](https://fullstack.school/mutation-testing-claude-code/)

- From one plain prompt, three fresh Claude Code agents wrote 45 to 58 tests each, with 99 to 100% line coverage. Stryker's 189 mutants left 9, 9 and 11 alive: scores of 95.2%, 95.2% and 94.2%. Every survivor was in the HTTP layer (`src/app.ts`); all 72 pricing mutants died.
- One round of "make each survivor fail a test" took all three suites to 98.4%. The 3 mutants left are equivalent: no input can tell them apart from the original, and each agent said so with the reason.
- `Authorization: Bearer toString` places an order as nobody, and no suite or mutant shows it ([bugs/prototype-keys.test.ts](bugs/prototype-keys.test.ts)). Two of the three agents found a prototype-key bug by reading the code and reported it instead of testing it.

## Run it

```bash
git clone https://github.com/fullstack-school/agent-test-mutants.git && cd agent-test-mutants
npm install
npm test            # all six suites and the two bug proofs, 323 tests
npm run mutation    # Stryker on suites/run-1-killed, fails under 95%
npm run measure     # every suite: coverage, survivors, score (about 2 minutes on 8 cores)
```

`results/*.json` holds each suite's numbers and its surviving mutants from the last `npm run measure`.

## Use it in your project

Stryker 10 with the tap runner runs `node:test` TypeScript files under Node 24 with no build step. Copy the config, point `tap.testFiles` and `mutate` at your folders, and set `break` a little under the score you have today:

<!-- include: stryker.config.mjs#config -->
```js
/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'tap', // node:test prints TAP; Stryker learns which test covers which mutant
  tap: { testFiles: ['suites/run-1-killed/*.test.ts'] },
  mutate: ['src/**/*.ts'],
  // TypeScript 7 has no JavaScript API, and Stryker's tsconfig rewrite needs one:
  // point it at a file that doesn't exist so it skips the rewrite.
  tsconfigFile: 'stryker-skip-tsconfig.json',
  ignorePatterns: ['reports', 'results'],
  reporters: ['clear-text', 'progress', 'html'],
  thresholds: { high: 98, low: 95, break: 95 }, // exit code 1 under 95%
};
```

Then give the survivors back to the agent with the prompt in [prompts/kill-survivors.md](prompts/kill-survivors.md), which lets it name a mutant it can't kill instead of writing a test that pins it.

## How it works

| File | What it does |
|---|---|
| `src/pricing.ts`, `src/app.ts` | The API: line items, coupons, shipping, tax; create, read and cancel orders over `node:http` |
| `prompts/write-tests.md` | The prompt each agent got, word for word |
| `suites/run-N/` | The tests each agent wrote, as written (imports moved one folder up, region comments added) |
| `suites/run-N-killed/` | The same agent's tests after the survivors prompt |
| `scripts/measure.mjs` | Node's coverage, then Stryker, for each suite; writes `results/<suite>.json` |
| `bugs/prototype-keys.test.ts` | Proves the two lookups that accept inherited names |
| `.github/workflows/ci.yml` | The kit's checks, and a `mutation` job that runs `npm run mutation` |

## What the tests prove

- Every suite passes against `src/` as it is: a suite that passes says nothing about a check the code never makes.
- `bugs/prototype-keys.test.ts`: `Bearer toString` gets 201 and an order with no `userId`, and a `toString` SKU gets 201 with a `null` total.
- The `mutation` CI job fails when `suites/run-1-killed` scores under 95%.

## Limits

One small API (189 mutants), three runs on 13 Dec 2026, Claude Opus 5.5 as Claude Code subagents. Other models, prompts and code bases will score differently. The bugs stay in `src/` so the numbers can be rerun; the fix is `Object.hasOwn(options.tokens, token)` and `Object.hasOwn(CATALOG, sku)`. Equivalent mutants were judged by the agents and checked by hand, not proven.

MIT licence. Questions and corrections: [open an issue](https://github.com/fullstack-school/agent-test-mutants/issues).
