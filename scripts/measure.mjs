// Measures one or more test suites against src/: tests, line and branch coverage
// (Node's own coverage), then Stryker's mutation score and the surviving mutants.
// Usage: node scripts/measure.mjs suites/run-1 [suites/run-2 …]
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

const dirs = process.argv.slice(2);
if (dirs.length === 0) {
  console.error('usage: node scripts/measure.mjs <suite dir> […]');
  process.exit(2);
}
mkdirSync('results', { recursive: true });
const { default: base } = await import('../stryker.config.mjs');
const rows = [];

for (const dir of dirs) {
  const name = basename(dir);
  const lcov = `results/${name}.lcov`;
  const tap = execFileSync(
    process.execPath,
    [
      '--test',
      '--experimental-test-coverage',
      '--test-coverage-include=src/**',
      '--test-reporter=tap',
      '--test-reporter-destination=stdout',
      '--test-reporter=lcov',
      `--test-reporter-destination=${lcov}`,
      `${dir}/*.test.ts`,
    ],
    { encoding: 'utf8' },
  );
  const tests = Number(tap.match(/^# tests (\d+)/m)?.[1]);
  const failed = Number(tap.match(/^# fail (\d+)/m)?.[1]);
  const sum = (key) =>
    [...readFileSync(lcov, 'utf8').matchAll(new RegExp(`^${key}:(\\d+)`, 'gm'))].reduce(
      (s, m) => s + Number(m[1]),
      0,
    );
  const lines = (100 * sum('LH')) / sum('LF');
  const branches = (100 * sum('BRH')) / sum('BRF');

  // #region stryker
  const config = `results/${name}.stryker.json`;
  writeFileSync(
    config,
    JSON.stringify({
      ...base,
      thresholds: { ...base.thresholds, break: null },
      tap: { testFiles: [`${dir}/*.test.ts`] },
      reporters: ['json'],
      jsonReporter: { fileName: `results/${name}.mutation.json` },
    }),
  );
  const started = performance.now();
  execFileSync('npx', ['stryker', 'run', config, '--logLevel', 'error'], { stdio: 'inherit' });
  const seconds = (performance.now() - started) / 1000;
  // #endregion
  rmSync(config);

  const report = JSON.parse(readFileSync(`results/${name}.mutation.json`, 'utf8'));
  const mutants = Object.entries(report.files).flatMap(([file, f]) =>
    f.mutants.map((m) => ({ file, ...m, source: f.source })),
  );
  const count = (status) => mutants.filter((m) => m.status === status).length;
  const detected = count('Killed') + count('Timeout');
  const valid = mutants.filter(
    (m) => !['CompileError', 'RuntimeError', 'Ignored'].includes(m.status),
  ).length;
  const survivors = mutants
    .filter((m) => m.status === 'Survived' || m.status === 'NoCoverage')
    .map((m) => {
      const line = m.source.split('\n')[m.location.start.line - 1].trim();
      return {
        status: m.status,
        mutator: m.mutatorName,
        at: `${m.file}:${m.location.start.line}`,
        line,
        replacement: m.replacement,
      };
    });
  const row = {
    suite: name,
    tests,
    failed,
    lines: Number(lines.toFixed(1)),
    branches: Number(branches.toFixed(1)),
    mutants: valid,
    killed: count('Killed'),
    timeout: count('Timeout'),
    survived: count('Survived'),
    noCoverage: count('NoCoverage'),
    score: Number(((100 * detected) / valid).toFixed(1)),
    seconds: Number(seconds.toFixed(1)),
  };
  writeFileSync(`results/${name}.json`, `${JSON.stringify({ ...row, survivors }, null, 2)}\n`);
  rmSync(lcov);
  rmSync(`results/${name}.mutation.json`);
  rows.push(row);
}

console.log(
  [
    'suite'.padEnd(12),
    'tests'.padStart(6),
    'lines'.padStart(7),
    'branches'.padStart(9),
    'survived'.padStart(9),
    'score'.padStart(8),
    `  floor ${base.thresholds.break}%`,
  ].join(' '),
);
for (const r of rows) {
  const cells = [
    r.suite.padEnd(12),
    String(r.tests).padStart(6),
    `${r.lines.toFixed(1)}%`.padStart(7),
    `${r.branches.toFixed(1)}%`.padStart(9),
    `${r.survived + r.noCoverage} of ${r.mutants}`.padStart(9),
    `${r.score.toFixed(1)}%`.padStart(8),
    r.score >= base.thresholds.break ? '  pass' : '  FAIL',
  ];
  console.log(cells.join(' '));
}
