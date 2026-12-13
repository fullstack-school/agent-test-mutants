// Stryker 10 for a TypeScript API tested with node:test, run by Node 24 with no build step.
// #region config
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
// #endregion
