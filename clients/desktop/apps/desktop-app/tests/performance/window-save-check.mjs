// Run release-like smoke file-explorer with CANOPY_PERF_WINDOW_SAVE=1.
// Keep stdout beside each --output arm.json as arm.log. Supply two alternating
// pairs: node window-save-check.mjs base1.json head1.json base2.json head2.json
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { percentile } from './statistics.mjs';

function readRun(file) {
  const report = JSON.parse(readFileSync(file, 'utf8'));
  const [scenario] = report.scenarios;
  assert.equal(report.benchmarkKind, 'release-like');
  assert.equal(report.profile, 'smoke');
  // The driver checkout can differ from the bundles it launches: qualify the
  // measured build.
  const build = report.source.measuredBuild;
  assert.match(build?.commit ?? '', /^[0-9a-f]{40}$/);
  assert.equal(build.dirty, false);
  assert.equal(scenario.name, 'file-explorer');
  assert.equal(scenario.status, 'ok');
  assert.equal(scenario.responsiveness.passed, true);
  const log = readFileSync(file.replace(/\.json$/, '.log'), 'utf8');
  const samples = JSON.parse(log.match(/^SAVE_MS (.+)$/m)?.[1] ?? 'null');
  assert.equal(samples?.length, 30);
  assert(samples.every((ms) => Number.isFinite(ms) && ms >= 0));
  const summary = scenario.monitoring.summary;
  assert(Number.isFinite(summary.totalWorkingSetDeltaMb));
  return {
    commit: build.commit,
    environment: report.environment,
    config: report.config,
    samples,
    growth: summary.totalWorkingSetDeltaMb,
    peak: summary.totalWorkingSetMb.max,
  };
}

function summarize(a, b) {
  assert.equal(a.commit, b.commit);
  const samples = [...a.samples, ...b.samples];
  return {
    commit: a.commit,
    p50: percentile(samples, 0.5),
    p99: percentile(samples, 0.99),
    growthMb: [a.growth, b.growth],
    peakMb: [a.peak, b.peak],
  };
}

const files = process.argv.slice(2);
assert.equal(new Set(files).size, 4);
assert.equal(files.length, 4);
const runs = files.map(readRun);
for (const run of runs.slice(1)) {
  assert.deepEqual(run.environment, runs[0].environment);
  assert.deepEqual(run.config, runs[0].config);
}
const develop = summarize(runs[0], runs[2]);
const head = summarize(runs[1], runs[3]);
assert.notEqual(develop.commit, head.commit);
console.log({ develop, head });
const limits = {
  median: head.p50 <= 2,
  tail: head.p99 <= develop.p99 * 1.1,
  // The regression was an increased scenario working-set delta in both pairs.
  workingSet: !head.growthMb.every((mb, i) => mb > develop.growthMb[i]),
};
console.log(limits);
if (Object.values(limits).includes(false)) process.exitCode = 1;
