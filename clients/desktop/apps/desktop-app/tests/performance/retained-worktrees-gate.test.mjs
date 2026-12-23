import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import yaml from 'js-yaml';
import picomatch from 'picomatch';
import ts from 'typescript';
import { micromark } from 'micromark';
import { gfm, gfmHtml } from 'micromark-extension-gfm';
import {
  assertStorageWriteAllowed,
  evaluateAdmittedWriter,
  evaluateStorageWrite,
  STORAGE_WRITER_PRINCIPALS,
  StorageWriteRefusedError,
} from '../../../../packages/core-runtime/src/storage/writer-authority.ts';
import { buildScenarioMetrics } from './results.mjs';
import {
  developBaselineRecord,
  formatGateSummary,
  formatMatchedSummary,
  judgeGate,
  judgeMatched,
  matchedDriverArgs,
  logLine,
  logSink,
  matchedVerdictLines,
  MAX_CODE_FENCE,
  runCli,
  summaryText,
  MATCHED_SIGNALS,
  readGateConfig,
  validateGateConfig,
} from './retained-worktrees-gate.mjs';
import {
  measureRetainedPhases,
  retainedEventWork,
  retainedIdleRates,
} from './retained-worktrees.mjs';
import {
  readWorkRatchetInputs,
  workRatchetFingerprint,
} from './work-ratchet.mjs';

// CAN-6969: the retained-worktrees-idle gate. Counts come from the
// scenario's phases through the real metric builder and are judged by the
// real work-counter ratchet; CPU is reported, and fails only when the gate is
// switched on and the runner calibrated as no slower than its norm.

const SCENARIO = 'retained-worktrees-idle';
const KEY = `${SCENARIO}.work.retained`;

function phases({
  staleReads = 0,
  focusReads = 0,
  idleCpu = 4,
  idleListCommits = 0,
} = {}) {
  return {
    idle: {
      seconds: 10,
      mainCpuPercentOfCore: idleCpu,
      metadataReadsPerSecond: 0,
      metadataCapturesPerSecond: 0,
      configReadsPerSecond: 0,
      metadataPerSecond: {},
      w5PerSecond: {
        'read.worktrees.list': 0.1,
        ...(idleListCommits
          ? { 'replace.worktrees': idleListCommits / 10 }
          : {}),
      },
    },
    // W5 reads live in the W5 rates, as in real runs; `metadata` holds only
    // config and recovery keys.
    stale: {
      seconds: 10,
      mainCpuPercentOfCore: idleCpu * 3,
      w5PerSecond: { 'read.manifest.project': staleReads * 2 },
      events: {
        key: 'send.desktop:session-snapshot-stale.main.messages',
        count: 20,
        perEvent: {
          metadataReads: staleReads,
          configReads: 0,
          metadata: { 'config.read': 0 },
          ipc: {
            'invoke.desktop:session-snapshot': 1,
            'invoke.worktree:recovery-list': 0,
            'invoke.preferences:load': 0,
          },
        },
      },
    },
    focus: {
      seconds: 10,
      mainCpuPercentOfCore: idleCpu * 2,
      w5PerSecond: { 'read.index.workspaces': focusReads },
      events: {
        key: 'window.focus',
        count: 10,
        perEvent: {
          metadataReads: focusReads,
          configReads: 0,
          metadata: {},
        },
      },
    },
  };
}

function run(counters, { profile = 'counters', status = 'ok' } = {}) {
  const work = retainedEventWork(counters);
  const scenario = {
    name: SCENARIO,
    status,
    durationMs: 1000,
    tasks: [],
    counters,
    work: work ? { retained: work } : {},
  };
  return {
    profile,
    benchmarkKind: 'e2e-relative',
    config: { retainedWorktrees: profile === 'counters' ? 30 : 110 },
    environment: {
      platform: 'darwin',
      architecture: 'arm64',
      electronVersion: '42.3.0',
      viewport: { width: 1400, height: 900 },
      windowVisible: false,
    },
    scenarios: [scenario],
    metrics: buildScenarioMetrics(scenario),
  };
}

/** The real registry, with ceilings for this scenario and chosen statuses. */
function inputsFor(result, { ceilings = {}, statuses = {} } = {}) {
  const real = readWorkRatchetInputs();
  const metrics = { ...real.registry.metrics };
  for (const [suffix, status] of Object.entries(statuses))
    metrics[`${KEY}.${suffix}`] = { ...metrics[`${KEY}.${suffix}`], status };
  return {
    registry: { ...real.registry, metrics },
    ceilings: {
      version: 1,
      profile: 'counters',
      platforms: {
        'darwin-arm64': {
          ...workRatchetFingerprint(result),
          scenarios: {
            [SCENARIO]: Object.fromEntries(
              Object.entries(ceilings).map(([suffix, value]) => [
                `work.retained.${suffix}`,
                value,
              ]),
            ),
          },
        },
      },
    },
  };
}

const config = () => readGateConfig();

/** Step 0's stale signal counts (CAN-6970) in every phase, plus a chat phase. */
function withStaleSignal(counters, { recoveryReads = 1 } = {}) {
  const perEvent = (builds) => ({
    snapshotBuilds: builds,
    stale: {
      'request.worktree-runtime-status': 2,
      'request.structural.workspace-metadata': 1,
      broadcast: 1,
      'snapshot.build': builds,
      'chat-activity.turn-start': 0.5,
    },
  });
  return {
    ...counters,
    idle: {
      ...counters.idle,
      snapshotBuildsPerSecond: 0.1,
      stalePerSecond: {
        'request.worktree-runtime-status': 0.2,
        broadcast: 0.1,
        'snapshot.build': 0.1,
      },
    },
    stale: {
      ...counters.stale,
      events: {
        ...counters.stale.events,
        perEvent: { ...counters.stale.events.perEvent, ...perEvent(1) },
      },
    },
    focus: {
      ...counters.focus,
      events: {
        ...counters.focus.events,
        perEvent: {
          ...counters.focus.events.perEvent,
          ...perEvent(0),
          metadata: { 'recovery.list': recoveryReads },
        },
      },
    },
    chat: {
      seconds: 10,
      mainCpuPercentOfCore: 6,
      w5PerSecond: {},
      events: {
        key: 'eventsApplied',
        count: 40,
        perEvent: { metadataReads: 0, configReads: 0, ...perEvent(0.25) },
      },
    },
  };
}

/** The values of a source table's quoted keys, such as 'request.org-project'. */
function tableValues(path, prefix) {
  const text = readFileSync(new URL(path, import.meta.url), 'utf8');
  return [
    ...new Set(
      [
        ...text.matchAll(
          new RegExp(`'(${prefix.replace('.', '\\.')}[^']+)'`, 'g'),
        ),
      ].map((match) => match[1]),
    ),
  ];
}

describe('retained-worktrees gate (CAN-6969)', () => {
  it('the checked-in config is report-only for CPU and judges three runs of each', () => {
    const gate = config();
    assert.equal(gate.cpuGate, 'report');
    assert.equal(gate.countRuns, 3);
    assert.equal(gate.cpuRuns, 3);
    assert.throws(() => validateGateConfig({ ...gate, cpuGate: 'warn' }));
  });

  it('turns each phase into per-event counts, and a phase with no events into nothing', () => {
    assert.deepEqual(retainedEventWork(phases({ staleReads: 3 })), {
      'idle.metadataReads': 0,
      'idle.metadataCaptures': 0,
      'idle.configReads': 0,
      'idle.listCommits': 0,
      'stale.perEvent.metadataReads': 3,
      'stale.perEvent.configReads': 0,
      'stale.perEvent.ipc.invoke.desktop:session-snapshot': 1,
      'stale.perEvent.ipc.invoke.worktree:recovery-list': 0,
      'stale.perEvent.ipc.invoke.preferences:load': 0,
      'focus.perEvent.metadataReads': 0,
      'focus.perEvent.configReads': 0,
      'focus.perEvent.recoveryListReads': 0,
    });
    const silent = phases();
    delete silent.stale.events.perEvent;
    assert.equal(retainedEventWork(silent), null);
    // Every counter it emits is registered, as advisory until PR 2.
    const { registry } = readWorkRatchetInputs();
    for (const suffix of Object.keys(retainedEventWork(phases())))
      assert.equal(registry.metrics[`${KEY}.${suffix}`]?.status, 'advisory');
  });

  it('report-only counts never fail, even over a ceiling, and show median, min and max', () => {
    const counts = [1, 1, 1].map((reads) => run(phases({ staleReads: reads })));
    const report = judgeGate({
      counts,
      config: config(),
      inputs: inputsFor(counts[0], {
        ceilings: { 'stale.perEvent.metadataReads': 0 },
      }),
    });
    assert.equal(report.passed, true);
    const row = report.counts.rows.find(
      (entry) => entry.key === `${KEY}.stale.perEvent.metadataReads`,
    );
    assert.deepEqual(
      { status: row.status, median: row.median, min: row.min, max: row.max },
      { status: 'advisory', median: 1, min: 1, max: 1 },
    );
    assert.equal(row.outcome, 'exceeded');
  });

  it('a gating count over its ceiling fails, on the median of the runs', () => {
    const over = [0, 2, 2].map((reads) => run(phases({ staleReads: reads })));
    const gating = { 'stale.perEvent.metadataReads': 'gating' };
    const failed = judgeGate({
      counts: over,
      config: config(),
      inputs: inputsFor(over[0], {
        ceilings: { 'stale.perEvent.metadataReads': 0 },
        statuses: gating,
      }),
    });
    assert.equal(failed.passed, false);
    assert.ok(
      failed.failures.some((line) =>
        line.startsWith(`${KEY}.stale.perEvent.metadataReads: exceeded`),
      ),
    );
    const steady = [0, 0, 0].map((reads) => run(phases({ staleReads: reads })));
    assert.equal(
      judgeGate({
        counts: steady,
        config: config(),
        inputs: inputsFor(steady[0], {
          ceilings: { 'stale.perEvent.metadataReads': 0 },
          statuses: gating,
        }),
      }).passed,
      true,
    );
  });

  it('a count that varies between runs is flagged, and cannot gate', () => {
    const varying = [0, 0, 1].map((reads) =>
      run(phases({ focusReads: reads })),
    );
    const advisory = judgeGate({
      counts: varying,
      config: config(),
      inputs: inputsFor(varying[0]),
    });
    assert.equal(advisory.passed, true);
    assert.match(
      formatGateSummary(advisory),
      /`focus\.perEvent\.metadataReads` \| advisory \| 0 \| 0 \| 1 \| - \| nondeterministic \|/,
    );
    const gating = judgeGate({
      counts: varying,
      config: config(),
      inputs: inputsFor(varying[0], {
        ceilings: { 'focus.perEvent.metadataReads': 1 },
        statuses: { 'focus.perEvent.metadataReads': 'gating' },
      }),
    });
    assert.equal(gating.passed, false);
    assert.ok(
      gating.failures.some((line) => line.includes('nondeterministic')),
    );
  });

  it('a broken run is an error, not a clean zero', () => {
    const counts = [
      run(phases()),
      run(phases()),
      run(phases(), { status: 'error' }),
    ];
    const report = judgeGate({
      counts,
      config: config(),
      inputs: inputsFor(counts[0]),
    });
    assert.equal(report.passed, false);
    assert.match(report.errors.join('\n'), /counts run 3: .* failed/);
    const short = judgeGate({
      counts: counts.slice(0, 2),
      config: config(),
      inputs: inputsFor(counts[0]),
    });
    assert.match(short.errors.join('\n'), /2 run\(s\), expected 3/);
    // A run whose phases saw no events emits no retained counts, wherever
    // it falls in the order.
    const silent = phases();
    delete silent.focus.events.perEvent;
    for (const position of [0, 1, 2]) {
      const mixed = [run(phases()), run(phases()), run(phases())];
      mixed[position] = run(silent);
      const report = judgeGate({
        counts: mixed,
        config: config(),
        inputs: inputsFor(mixed[(position + 1) % 3]),
      });
      assert.equal(report.passed, false);
      assert.match(
        report.errors.join('\n'),
        new RegExp(`counts run ${position + 1}: .* emitted no retained counts`),
      );
    }
    // A launch that wrote no result reads as null and did not run.
    const missing = judgeGate({
      counts: [run(phases()), run(phases()), null],
      config: config(),
      inputs: inputsFor(counts[0]),
    });
    assert.match(missing.errors.join('\n'), /counts run 3: .* did not run/);
  });

  it('CPU is reported; it fails only when switched on and the runner calibrated as no slower than its norm', () => {
    const counts = [0, 0, 0].map(() => run(phases()));
    const cpu = [12, 14, 13].map((idleCpu) =>
      run(phases({ idleCpu }), { profile: 'baseline' }),
    );
    const inputs = inputsFor(counts[0]);
    const judge = (overrides, calibration) =>
      judgeGate({
        counts,
        cpu,
        calibration,
        config: { ...config(), ...overrides },
        inputs,
      });
    const norm = { calibration: { normMs: 100, slowMarginPercent: 25 } };

    const reported = judge({ ...norm }, { medianMs: 100 });
    assert.equal(reported.cpu.outcome, 'over');
    assert.deepEqual(
      {
        median: reported.cpu.phases.idle.median,
        min: reported.cpu.phases.idle.min,
        max: reported.cpu.phases.idle.max,
      },
      { median: 13, min: 12, max: 14 },
    );
    assert.equal(reported.passed, true, 'report mode never fails on CPU');

    assert.equal(
      judge({ ...norm, cpuGate: 'fail' }, { medianMs: 100 }).passed,
      false,
    );
    const slow = judge({ ...norm, cpuGate: 'fail' }, { medianMs: 140 });
    assert.equal(slow.cpu.calibrationState, 'slow');
    assert.equal(slow.cpu.outcome, 'inconclusive');
    assert.equal(
      slow.passed,
      true,
      'a slow runner is inconclusive, never a failure',
    );
    assert.equal(
      judge({ cpuGate: 'fail' }, { medianMs: 100 }).cpu.calibrationState,
      'no-norm',
    );
  });

  it('a CPU run that failed or wrote nothing fails the gate, while unmeasured CPU does not', () => {
    const counts = [0, 0, 0].map(() => run(phases()));
    const inputs = inputsFor(counts[0]);
    const judge = (cpu) => judgeGate({ counts, cpu, config: config(), inputs });
    const missing = judge([null, null, null]);
    assert.equal(missing.passed, false);
    assert.match(missing.errors.join('\n'), /cpu run 1: .* did not run/);
    const crashed = judge([
      run(phases(), { profile: 'baseline' }),
      run(phases(), { profile: 'baseline' }),
      run(phases(), { profile: 'baseline', status: 'error' }),
    ]);
    assert.equal(crashed.passed, false);
    assert.match(crashed.errors.join('\n'), /cpu run 3: .* failed/);
    // Runs that timed out as unresponsive, with no phase measured.
    const timedOut = judge(
      [1, 2, 3].map(() => {
        const result = run(phases(), {
          profile: 'baseline',
          status: 'unresponsive',
        });
        result.scenarios[0].counters = {};
        return result;
      }),
    );
    assert.equal(timedOut.passed, false);
    assert.match(
      timedOut.errors.join('\n'),
      /cpu run 1: .* \(unresponsive\) measured no CPU for idle, stale, focus/,
    );
    assert.equal(judge([]).passed, true, 'a PR run measures no CPU');
  });

  it('maps the stale signal counts into each phase, with idle rates as totals and a missing source as nothing', () => {
    const work = retainedEventWork(withStaleSignal(phases()));
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(work).filter(
          ([key]) => key.includes('.stale.') || key.endsWith('snapshotBuilds'),
        ),
      ),
      {
        'idle.snapshotBuilds': 1,
        'idle.stale.broadcast': 1,
        'idle.stale.requests': 2,
        'idle.stale.request.worktree-runtime-status': 2,
        'stale.perEvent.snapshotBuilds': 1,
        'stale.perEvent.stale.broadcast': 1,
        'stale.perEvent.stale.requests': 3,
        'stale.perEvent.stale.request.worktree-runtime-status': 2,
        'stale.perEvent.stale.request.structural.workspace-metadata': 1,
        'stale.perEvent.stale.chat-activity.turn-start': 0.5,
        'focus.perEvent.snapshotBuilds': 0,
        'focus.perEvent.stale.broadcast': 1,
        'focus.perEvent.stale.requests': 3,
        'focus.perEvent.stale.request.worktree-runtime-status': 2,
        'focus.perEvent.stale.request.structural.workspace-metadata': 1,
        'focus.perEvent.stale.chat-activity.turn-start': 0.5,
        'chat.perEvent.snapshotBuilds': 0.25,
        'chat.perEvent.stale.broadcast': 1,
        'chat.perEvent.stale.requests': 3,
        'chat.perEvent.stale.request.worktree-runtime-status': 2,
        'chat.perEvent.stale.request.structural.workspace-metadata': 1,
        'chat.perEvent.stale.chat-activity.turn-start': 0.5,
      },
    );
    assert.equal(work['focus.perEvent.recoveryListReads'], 1);
    assert.equal(work['chat.perEvent.metadataReads'], 0);
    // Snapshot builds are reported once, never again as a stale source.
    assert.ok(
      !Object.keys(work).some((key) => key.endsWith('.snapshot.build')),
    );
    // Every counter registered for the stale signal is emitted, as advisory.
    const { registry } = readWorkRatchetInputs();
    const registered = Object.keys(registry.metrics)
      .filter((key) => key.startsWith(`${KEY}.`))
      .map((key) => key.slice(KEY.length + 1));
    for (const suffix of registered) {
      assert.ok(suffix in work, `${suffix} is registered but not emitted`);
      assert.equal(registry.metrics[`${KEY}.${suffix}`].status, 'advisory');
    }
    // The per-source counts are reported, never judged.
    assert.equal(
      registry.metrics[
        `${KEY}.stale.perEvent.stale.request.worktree-runtime-status`
      ],
      undefined,
    );

    // A build without the stale source emits none of its counts.
    const legacy = withStaleSignal(phases());
    legacy.idle.stalePerSecond = null;
    legacy.idle.snapshotBuildsPerSecond = null;
    legacy.stale.events.perEvent.stale = null;
    legacy.stale.events.perEvent.snapshotBuilds = null;
    const without = retainedEventWork(legacy);
    assert.ok(!('idle.snapshotBuilds' in without));
    assert.ok(!('idle.stale.requests' in without));
    assert.ok(!('stale.perEvent.snapshotBuilds' in without));
    assert.ok(!('stale.perEvent.stale.broadcast' in without));
    // A run with no chat phase, such as a release-like build, drops only
    // the chat counts.
    const noChat = withStaleSignal(phases());
    noChat.chat = null;
    const partial = retainedEventWork(noChat);
    assert.ok(!Object.keys(partial).some((key) => key.startsWith('chat.')));
    assert.equal(partial['stale.perEvent.stale.requests'], 3);
  });

  it('counts every stale request source the app records, and none of the others, as a request', () => {
    const sources = tableValues(
      '../../src/main/services/desktop-session-snapshot-invalidation.ts',
      'request.',
    );
    const reasons = tableValues(
      '../../../../packages/desktop-shared/src/node/agent/session/session-manager.ts',
      'chat-activity.',
    );
    assert.ok(sources.length >= 20, `found ${sources.length} request sources`);
    assert.ok(reasons.length >= 3, `found ${reasons.length} activity reasons`);
    const counters = withStaleSignal(phases());
    counters.stale.events.perEvent.stale = Object.fromEntries(
      [...sources, ...reasons, 'broadcast'].map((key) => [key, 1]),
    );
    const work = retainedEventWork(counters);
    assert.equal(work['stale.perEvent.stale.requests'], sources.length);
    for (const key of [...sources, ...reasons])
      assert.equal(work[`stale.perEvent.stale.${key}`], 1);
  });

  it('warns, never fails, when recovery list reads per focus pass 1 (CAN-6934)', () => {
    const gate = config();
    assert.deepEqual(
      gate.flags.map(({ metric, above }) => ({ metric, above })),
      [
        { metric: 'focus.perEvent.recoveryListReads', above: 1 },
        { metric: 'idle.listCommits', above: 0 },
      ],
    );
    assert.match(gate.flags[0].reason, /CAN-6934/);
    assert.match(gate.flags[1].reason, /CAN-8628/);
    const { registry } = readWorkRatchetInputs();
    for (const flag of gate.flags)
      assert.equal(
        registry.metrics[`${KEY}.${flag.metric}`]?.status,
        'advisory',
      );
    assert.throws(() =>
      validateGateConfig({ ...gate, flags: [{ metric: 'x', above: 1 }] }),
    );

    const judge = (reads) => {
      const counts = reads.map((value) =>
        run(withStaleSignal(phases(), { recoveryReads: value })),
      );
      return judgeGate({ counts, config: gate, inputs: inputsFor(counts[0]) });
    };
    const flag = (report) => report.flags[0];
    assert.equal(flag(judge([1, 1, 1])).outcome, 'ok');
    const over = judge([1.01, 1.01, 1.01]);
    assert.deepEqual(
      { outcome: flag(over).outcome, median: flag(over).median },
      { outcome: 'flagged', median: 1.01 },
    );
    assert.equal(over.passed, true, 'a watched count warns, never fails');
    const summary = formatGateSummary(over);
    assert.match(
      summary,
      /- Warning: focus\.perEvent\.recoveryListReads is 1\.01, above 1: .*CAN-6934/,
    );
    assert.match(
      summary,
      /`focus\.perEvent\.recoveryListReads` \| 1\.01 \| 1 \| flagged \|/,
    );
    // A nightly run names the flagged value and the commits it covers, and
    // still passes.
    const nightlyCounts = [1.5, 1.5, 1.5].map((value) =>
      run(withStaleSignal(phases(), { recoveryReads: value })),
    );
    const nightly = judgeGate({
      counts: nightlyCounts,
      config: gate,
      inputs: inputsFor(nightlyCounts[0]),
      commitRange: '1111111aaaa..2222222bbbb',
    });
    assert.equal(nightly.passed, true);
    assert.match(
      formatGateSummary(nightly),
      /- Warning: focus\.perEvent\.recoveryListReads is 1\.5, above 1: .*CAN-6934\. Commits in this run's window: 1111111aaaa\.\.2222222bbbb\./,
    );
    // The median decides: one run over the line is not a flag.
    assert.equal(flag(judge([1, 1, 3])).outcome, 'ok');
    // A run without the metadata source has no count, which is not a pass.
    const legacy = [1, 2, 3].map(() => {
      const counters = withStaleSignal(phases());
      counters.focus.events.perEvent.metadata = null;
      return run(counters);
    });
    const missing = judgeGate({
      counts: legacy,
      config: gate,
      inputs: inputsFor(legacy[0]),
    });
    assert.deepEqual(
      { outcome: flag(missing).outcome, median: flag(missing).median },
      { outcome: 'missing', median: null },
    );
  });

  it('warns, never fails, on any worktree list write in the settled idle window (CAN-8628)', () => {
    const gate = config();
    const listFlag = (writes) => {
      const counts = writes.map((idleListCommits) =>
        run(withStaleSignal(phases({ idleListCommits }))),
      );
      return judgeGate({ counts, config: gate, inputs: inputsFor(counts[0]) })
        .flags[1];
    };
    assert.deepEqual(
      {
        outcome: listFlag([0, 0, 0]).outcome,
        median: listFlag([0, 0, 0]).median,
      },
      { outcome: 'ok', median: 0 },
    );
    const written = listFlag([1, 1, 2]);
    assert.deepEqual(
      {
        metric: written.metric,
        outcome: written.outcome,
        median: written.median,
      },
      { metric: 'idle.listCommits', outcome: 'flagged', median: 1 },
    );
    // A build without work counters counted nothing, which is not a zero.
    const uncounted = [1, 2, 3].map(() => {
      const counters = withStaleSignal(phases());
      counters.idle.metadataPerSecond = null;
      return run(counters);
    });
    assert.equal(
      judgeGate({
        counts: uncounted,
        config: gate,
        inputs: inputsFor(uncounted[0]),
      }).flags[1].outcome,
      'missing',
    );
  });

  it('a PR event that skips the gate gets a neutral not-run check, and only ci:run plus a gate path starts it', () => {
    const workflow = readFileSync(
      new URL(
        '../../../../.github/workflows/desktop-perf-retained-worktrees.yml',
        import.meta.url,
      ),
      'utf8',
    );
    const job = (id) => {
      const start = workflow.indexOf(`\n  ${id}:\n`);
      assert.ok(start >= 0, `${id} job exists`);
      const rest = workflow.slice(start + 1);
      const next = rest.slice(1).search(/\n {2}[a-z-]+:\n/);
      return next < 0 ? rest : rest.slice(0, next + 1);
    };
    const changes = job('changes');
    const gate = job('gate');
    // The change check runs on every PR event, so it can say why the gate
    // didn't run, and it alone may write checks.
    assert.match(
      changes,
      /if: \$\{\{ github\.event_name == 'pull_request' \}\}\n/,
    );
    assert.match(changes, /checks: write/);
    assert.doesNotMatch(gate, /checks: write/);
    assert.match(changes, /conclusion=neutral/);
    assert.match(changes, /not_run='Retained worktrees gate \(not run\)'/);
    // In either order: a not-run check is retired once the gate runs on
    // that head, and updated rather than duplicated by a later skip.
    assert.match(
      changes,
      /if \[\[ "\$REQUESTED" == true && "\$GATE_PATHS" == true \]\]; then\n\s+for id in \$existing; do\n\s+gh api -X PATCH "repos\/\$REPO\/check-runs\/\$id" \\\n\s+-f conclusion=skipped/,
    );
    assert.match(
      changes,
      /if \[\[ -n "\$existing" \]\]; then\n\s+for id in \$existing; do\n\s+gh api -X PATCH/,
    );
    // An event running alongside a requested run, such as another label
    // added with ci:run, writes nothing, before it could post a check.
    assert.match(
      changes,
      /HAS_CI_RUN: \$\{\{ contains\(github\.event\.pull_request\.labels\.\*\.name, 'ci:run'\) \}\}/,
    );
    const covered = changes.indexOf(
      'if [[ "$HAS_CI_RUN" == true && "$GATE_PATHS" == true ]]; then',
    );
    assert.ok(covered > 0, 'a covered head writes no not-run check');
    assert.ok(
      covered < changes.indexOf('gh api -X POST "repos/$REPO/check-runs"'),
      'the covered-head exit comes before any post',
    );
    // The gate still needs both ci:run and a changed gate path on a PR.
    assert.match(
      gate,
      /needs\.changes\.outputs\.requested == 'true' && needs\.changes\.outputs\.gate == 'true'\)\) \}\}/,
    );
    assert.match(
      changes,
      /REQUESTED: \$\{\{ \(github\.event\.action == 'labeled' && github\.event\.label\.name == 'ci:run'\) \|\| \(github\.event\.action != 'labeled' && contains\(github\.event\.pull_request\.labels\.\*\.name, 'ci:run'\)\) \}\}/,
    );
    // The nightly and dispatch runs are unchanged.
    assert.match(workflow, /schedule:\n {4}- cron: '23 3 \* \* \*'/);
    assert.match(workflow, /workflow_dispatch:/);
    // A flagged nightly names its merge window without failing the run.
    assert.match(
      gate,
      /--commit-range "\$\{LAST_GREEN:0:11\}\.\.\$\{HEAD_SHA:0:11\}"/,
    );
    assert.match(
      gate,
      /name: Name the merge window\n {8}if: \$\{\{ !cancelled\(\) && github\.event_name == 'schedule' && \(failure\(\) \|\| steps\.judge\.outputs\.flagged == 'true'\) \}\}/,
    );
  });

  it('the summary names the sources behind each event', () => {
    const counts = [2, 2, 2].map((reads) => run(phases({ staleReads: reads })));
    const summary = formatGateSummary(
      judgeGate({ counts, config: config(), inputs: inputsFor(counts[0]) }),
    );
    assert.match(summary, /#### stale per signal/);
    assert.match(summary, /`read\.manifest\.project` \| 2 \| 2 \| 2 \|/);
    assert.match(
      summary,
      /`invoke\.desktop:session-snapshot` \| 1 \| 1 \| 1 \|/,
    );
    assert.match(summary, /#### idle W5 per second/);
    assert.match(summary, /Not measured in this run\./);

    // The stale signal by the source that asked, per event and while idle,
    // and the per-source counts reported outside the judged table.
    const signalled = [1, 2, 3].map(() => run(withStaleSignal(phases())));
    const detailed = formatGateSummary(
      judgeGate({
        counts: signalled,
        config: config(),
        inputs: inputsFor(signalled[0]),
      }),
    );
    assert.match(
      detailed,
      /`stale\.request\.worktree-runtime-status` \| 2 \| 2 \| 2 \|/,
    );
    assert.match(detailed, /#### chat per provider event/);
    assert.match(detailed, /#### idle stale signal per second/);
    assert.match(
      detailed,
      /\d+ more counts, such as the stale signal by source, are reported, never judged/,
    );
    assert.doesNotMatch(
      detailed,
      /\| `stale\.perEvent\.stale\.request\.worktree-runtime-status` \| unregistered/,
    );
  });
});

// CAN-7148: the blocking matched run for workspace-state changes. One
// interleaved before/after run at the 170 tier, judged on three idle signals;
// only a significant REGRESSED signal fails, and only when no accepted
// regression with a named approver and a dated follow-up covers it.

// Main's count of worktree list writes, on every store (CAN-5532 counters).
const LIST_WRITE = 'replace.worktrees';

function idle({ cpu = 4, reads = 1, captures = 0.5, listCommits = 0 } = {}) {
  return {
    seconds: 60,
    mainCpuPercentOfCore: cpu,
    metadataReadsPerSecond: reads,
    metadataCapturesPerSecond: captures,
    metadataPerSecond: { 'config.read': 0.1 },
    w5PerSecond: listCommits ? { [LIST_WRITE]: listCommits } : {},
  };
}

function side(
  phases,
  {
    runId = 'run-1',
    profile = 'stress',
    worktrees = 170,
    commit = 'a'.repeat(40),
    dirty = false,
    statuses = [],
  } = {},
) {
  return {
    profile,
    config: { retainedWorktrees: worktrees },
    source: { commit: 'd'.repeat(40), measuredBuild: { commit, dirty } },
    environment: {
      platform: 'darwin',
      architecture: 'arm64',
      cpuModel: 'Apple M2',
    },
    repeat: { count: phases.length, interleaved: { runId } },
    scenarios: phases.map((phase, sample) => ({
      name: SCENARIO,
      status: statuses[sample] ?? 'ok',
      sample,
      counters: { idle: phase },
    })),
  };
}

const cpus = (values) => values.map((cpu) => idle({ cpu }));
const STEADY = [4, 4.2, 3.9, 4.1, 4];
const HOT = [6, 6.2, 5.9, 6.1, 6];

// Blocking unless an override says otherwise, so the documented rollback
// (live matched.gate "report") leaves these behaviour checks unchanged.
function matchedConfig(overrides = {}) {
  const gate = config();
  return {
    ...gate,
    matched: { ...gate.matched, gate: 'block', ...overrides },
  };
}

const accepted = (overrides = {}) => ({
  pr: 9850,
  signals: ['mainCpuIdlePercent'],
  approver: 'Mike',
  approvedOn: '2026-11-17',
  followUp: { ticket: 'CAN-7200', due: '2026-12-15' },
  reason: 'Counting W5 reads in packaged builds costs idle CPU until CAN-7200.',
  ...overrides,
});

describe('retained-worktrees matched gate (CAN-7148)', () => {
  it('judges at the 170 tier on exactly the three idle signals, with samples enough to ever reach significance', () => {
    const { matched } = config();
    // "report" is the documented rollback; both are supported live modes.
    assert.ok(['block', 'report'].includes(matched.gate), matched.gate);
    assert.equal(matched.profile, 'stress');
    assert.equal(matched.retainedWorktrees, 170);
    assert.equal(matched.repeat, 5);
    assert.equal(matched.warmup, 0);
    assert.deepEqual(
      matched.signals.map((signal) => signal.id),
      Object.keys(MATCHED_SIGNALS),
    );
    assert.deepEqual(Object.keys(MATCHED_SIGNALS), [
      'mainCpuIdlePercent',
      'w5MetadataReadsAndCapturesPerSecond',
      'worktreeListCommitsPerMinute',
    ]);
    assert.deepEqual(matchedDriverArgs(config()), [
      '--profile',
      'stress',
      '--scenarios',
      SCENARIO,
      '--repeat',
      String(matched.repeat),
      '--warmup',
      String(matched.warmup),
      '--order',
      'abba',
    ]);
    const invalid = (overrides) =>
      assert.throws(() => validateGateConfig(matchedConfig(overrides)));
    // Four samples per side can never pass a Holm step over three signals.
    invalid({ repeat: 4 });
    invalid({ gate: 'warn' });
    invalid({ signals: matched.signals.slice(1) });
    invalid({
      signals: matched.signals.map((signal, index) =>
        index === 0 ? { ...signal, minEffectAbsolute: 0 } : signal,
      ),
    });
    const gate = config();
    delete gate.matched;
    assert.throws(() => validateGateConfig(gate), /matched section/);
  });

  it('stops after idle only for the matched stress run, skipping both later settles', async () => {
    const measured = withStaleSignal(phases());
    const calls = [];
    const record = (name) => async () => {
      calls.push(name);
      return measured[name];
    };
    const run = (profile, env) =>
      measureRetainedPhases(
        {
          profile,
          idle: measured.idle,
          stale: record('stale'),
          focus: record('focus'),
          chat: record('chat'),
          settle: record('settle'),
        },
        env,
      );
    const matched = { RETAINED_WORKTREES_MATCHED_GATE: 'true' };
    const result = await run('stress', matched);
    assert.deepEqual(result, { idle: measured.idle });
    assert.deepEqual(calls, []);
    assert.equal(retainedEventWork(result), null);

    for (const [profile, env] of [
      ['stress', {}],
      ['stress', { RETAINED_WORKTREES_MATCHED_GATE: 'false' }],
      ['baseline', matched],
      ['counters', matched],
      ['smoke', matched],
    ]) {
      calls.length = 0;
      assert.deepEqual(await run(profile, env), measured);
      assert.deepEqual(calls, ['stale', 'settle', 'focus', 'settle', 'chat']);
    }
  });

  it('reads the signals from the idle phase: CPU, reads plus captures, and list commits per minute', () => {
    const phase = idle({
      cpu: 7.5,
      reads: 2.25,
      captures: 0.5,
      listCommits: 0.05,
    });
    assert.equal(MATCHED_SIGNALS.mainCpuIdlePercent(phase), 7.5);
    assert.equal(
      MATCHED_SIGNALS.w5MetadataReadsAndCapturesPerSecond(phase),
      2.75,
    );
    assert.equal(MATCHED_SIGNALS.worktreeListCommitsPerMinute(phase), 3);
    assert.equal(MATCHED_SIGNALS.worktreeListCommitsPerMinute(idle()), 0);

    // From main's counter snapshots, as the scenario reads them: two list
    // writes and a host commit label in one idle minute.
    const sample = (at, cpu, w5) => ({
      at,
      cpu: { user: cpu, system: 0 },
      w5,
      ipc: {},
      metadata: {},
    });
    const rates = retainedIdleRates(
      sample(0, 0, { 'replace.worktrees': 1, 'read.index.view': 0 }),
      sample(60_000, 3_000_000, {
        'replace.worktrees': 3,
        'host.commit.w5.worktree_list.write': 5,
        'read.index.view': 120,
        'readView.captured': 30,
      }),
    );
    assert.equal(MATCHED_SIGNALS.mainCpuIdlePercent(rates), 5);
    assert.equal(
      MATCHED_SIGNALS.w5MetadataReadsAndCapturesPerSecond(rates),
      2.5,
    );
    assert.equal(MATCHED_SIGNALS.worktreeListCommitsPerMinute(rates), 2);
  });

  it('identical and noisy runs are inconclusive and pass; a credible regression in any signal fails', () => {
    const judge = (baseline, candidate, overrides) =>
      judgeMatched({
        baseline: side(baseline),
        candidate: side(candidate),
        config: matchedConfig(overrides),
        pr: 1,
      });
    const same = judge(cpus(STEADY), cpus(STEADY));
    assert.equal(same.passed, true);
    assert.equal(same.verdict, 'inconclusive');
    const noisy = judge(cpus(STEADY), cpus([3.8, 6, 4.2, 7, 4]));
    assert.equal(noisy.passed, true, 'an overlapping shift is inconclusive');
    const small = judge(cpus(STEADY), cpus(STEADY.map((cpu) => cpu + 0.5)));
    assert.equal(small.passed, true);
    assert.equal(small.signals[0].reason, 'below-effect-floor');
    const better = judge(cpus(HOT), cpus(STEADY));
    assert.equal(better.passed, true);
    assert.equal(better.signals[0].verdict, 'improved');

    const hot = judge(cpus(STEADY), cpus(HOT));
    assert.equal(hot.passed, false);
    assert.deepEqual(hot.failures, ['mainCpuIdlePercent']);
    const summary = formatMatchedSummary(hot);
    assert.match(summary, /## Retained-worktrees matched gate: FAIL/);
    assert.match(
      summary,
      /- Failed: Main CPU at idle REGRESSED \(p50 4 -> 6 % of one core\)\. To merge anyway, add an accepted regression for PR #1/,
    );
    const reads = judge(
      [1, 1, 1, 1, 1].map((value) => idle({ reads: value })),
      [3, 3, 3, 3, 3].map((value) => idle({ reads: value })),
    );
    assert.deepEqual(reads.failures, ['w5MetadataReadsAndCapturesPerSecond']);
    const commits = judge(
      cpus(STEADY),
      STEADY.map((cpu) => idle({ cpu, listCommits: 0.05 })),
    );
    assert.deepEqual(commits.failures, ['worktreeListCommitsPerMinute']);
    // gate 'report' is the rollback: it judges and never fails.
    const reported = judge(cpus(STEADY), cpus(HOT), { gate: 'report' });
    assert.equal(reported.passed, true);
    assert.match(formatMatchedSummary(reported), /pass \(report only\)/);
    assert.match(
      formatMatchedSummary(reported),
      /- Reported: Main CPU at idle REGRESSED/,
    );
  });

  it('a regression passes only with an accepted regression for this PR and signal, with a named approver and a dated follow-up', () => {
    const judge = (entries, pr = 9850) =>
      judgeMatched({
        baseline: side(cpus(STEADY)),
        candidate: side(cpus(HOT)),
        config: matchedConfig({ acceptedRegressions: entries }),
        pr,
      });
    const ok = judge([accepted()]);
    assert.equal(ok.passed, true);
    assert.deepEqual(ok.accepted, ['mainCpuIdlePercent']);
    assert.match(
      formatMatchedSummary(ok),
      /- Accepted: Main CPU at idle REGRESSED .* accepted for PR #9850 by Mike on 2026-11-17; follow-up CAN-7200 due 2026-12-15\./,
    );
    assert.equal(judge([accepted()], 9851).passed, false, 'another PR');
    assert.equal(judge([accepted()], null).passed, false, 'no PR');
    assert.equal(
      judge([accepted({ signals: ['worktreeListCommitsPerMinute'] })]).passed,
      false,
      'another signal',
    );
    for (const broken of [
      accepted({ approver: '' }),
      accepted({ approver: 'TBD' }),
      accepted({ approver: '<name>' }),
      accepted({ followUp: undefined }),
      accepted({ followUp: { ticket: 'CAN-7200' } }),
      accepted({ followUp: { due: '2026-12-15' } }),
      accepted({ followUp: { ticket: 'later', due: '2026-12-15' } }),
      accepted({ followUp: { ticket: 'CAN-7200', due: '2026-11-01' } }),
      accepted({ followUp: { ticket: 'CAN-7200', due: '2026-02-30' } }),
      accepted({ approvedOn: '17/11/2026' }),
      accepted({ signals: [] }),
      accepted({ signals: ['mainCpu'] }),
      accepted({ pr: undefined }),
      accepted({ reason: '' }),
    ])
      assert.throws(
        () =>
          validateGateConfig(matchedConfig({ acceptedRegressions: [broken] })),
        undefined,
        JSON.stringify(broken),
      );
  });

  it('a broken or mismatched run is an error that a blocking gate never passes', () => {
    const judge = (baseline, candidate) =>
      judgeMatched({ baseline, candidate, config: matchedConfig(), pr: 1 });
    const good = () => side(cpus(STEADY));
    const failsWith = (report, pattern) => {
      assert.equal(report.passed, false);
      assert.match(report.errors.join('\n'), pattern);
    };
    failsWith(judge(null, good()), /baseline: no result/);
    // Under the report-only rollback a broken run is still reported, not failed.
    const reportOnly = judgeMatched({
      baseline: null,
      candidate: good(),
      config: matchedConfig({ gate: 'report' }),
      pr: 1,
    });
    assert.equal(reportOnly.passed, true);
    assert.match(
      formatMatchedSummary(reportOnly),
      /gate: pass \(report only\)[\s\S]*- Error: baseline: no result/,
    );
    failsWith(
      judge(good(), side(cpus(STEADY), { profile: 'baseline' })),
      /profile baseline, expected stress/,
    );
    failsWith(
      judge(good(), side(cpus(STEADY), { worktrees: 110 })),
      /110 retained worktrees, expected 170/,
    );
    failsWith(
      judge(good(), side(cpus(STEADY.slice(0, 4)))),
      /4 sample\(s\) .* expected at least 5/,
    );
    failsWith(
      judge(good(), side(cpus(STEADY), { runId: 'run-2' })),
      /not the two sides of one interleaved run/,
    );
    const crashed = side(cpus(STEADY));
    crashed.scenarios[2] = {
      ...crashed.scenarios[2],
      status: 'error',
      error: 'boom',
    };
    failsWith(judge(good(), crashed), /candidate sample 3: .* failed: boom/);
    const uncounted = side(cpus(STEADY));
    uncounted.scenarios[0].counters.idle.metadataPerSecond = null;
    failsWith(
      judge(uncounted, good()),
      /baseline sample 1: no idle work counters/,
    );
    const unmeasured = side(cpus(STEADY));
    unmeasured.scenarios[1].counters.idle.mainCpuPercentOfCore = null;
    failsWith(
      judge(good(), unmeasured),
      /candidate sample 2: measured no mainCpuIdlePercent/,
    );
    // An unresponsive sample still measured its idle window: kept, noted.
    const slow = judge(
      good(),
      side(cpus(STEADY), { statuses: ['unresponsive'] }),
    );
    assert.equal(slow.passed, true);
    assert.deepEqual(slow.notes, ['candidate sample 1: unresponsive']);
    // CAN-8628: list writes that never went quiet are kept and named.
    const unquiet = side(cpus(STEADY), { statuses: ['unresponsive'] });
    unquiet.scenarios[0].counters.retained = {
      listQuiet: { measured: true, timedOut: true },
    };
    assert.deepEqual(judge(good(), unquiet).notes, [
      'candidate sample 1: unresponsive',
      'candidate sample 1: worktree list writes were not quiet before the idle window',
    ]);
  });

  it('prints the verdict and the ::error annotation, with artifact and config text kept to one line', () => {
    const judge = (baseline, candidate, overrides) =>
      judgeMatched({
        baseline: side(baseline),
        candidate: side(candidate),
        config: matchedConfig(overrides),
        pr: 1,
      });
    assert.deepEqual(matchedVerdictLines(judge(cpus(STEADY), cpus(STEADY))), [
      'Retained worktrees matched gate: PASS',
      '  mainCpuIdlePercent INCONCLUSIVE | p50 4 -> 4 % of one core | adjusted p 1.0',
      '  w5MetadataReadsAndCapturesPerSecond INCONCLUSIVE | p50 1.5 -> 1.5 /s | adjusted p -',
      '  worktreeListCommitsPerMinute INCONCLUSIVE | p50 0 -> 0 /min | adjusted p -',
    ]);
    const hot = matchedVerdictLines(judge(cpus(STEADY), cpus(HOT)));
    assert.equal(hot[0], 'Retained worktrees matched gate: FAIL');
    assert.match(hot[1], /^ {2}mainCpuIdlePercent REGRESSED \| p50 4 -> 6 /);
    assert.equal(
      hot.at(-1),
      '::error title=Retained worktrees matched gate::Regressed signals: mainCpuIdlePercent',
    );
    const reported = matchedVerdictLines(
      judge(cpus(STEADY), cpus(HOT), { gate: 'report' }),
    );
    assert.equal(
      reported[0],
      'Retained worktrees matched gate: PASS (report only)',
    );
    assert.ok(!reported.some((line) => line.startsWith('::')));

    // A sample error from a result artifact cannot start a workflow command.
    const crashed = side(cpus(STEADY));
    crashed.scenarios[0] = {
      ...crashed.scenarios[0],
      status: 'error',
      error: 'boom\n::error::forged\r\n::add-mask::x',
    };
    const report = judgeMatched({
      baseline: side(cpus(STEADY)),
      candidate: crashed,
      config: matchedConfig(),
      pr: 1,
    });
    const lines = matchedVerdictLines(report).join('\n').split('\n');
    assert.ok(
      lines.every((line) => !/^\s*::(?!error title=Retained)/.test(line)),
    );
    assert.ok(
      lines.includes(
        '  Error: candidate sample 1: retained-worktrees-idle failed: boom : :error: :forged : :add-mask: :x',
      ),
    );
    assert.ok(
      formatMatchedSummary(report)
        .split('\n')
        .every((line) => !line.startsWith('::')),
    );
    // An id, unit or label with a line break or other control character is
    // refused.
    const withSignal = (field, value) =>
      matchedConfig({
        signals: config().matched.signals.map((signal, index) =>
          index === 1 ? { ...signal, [field]: value } : signal,
        ),
      });
    for (const unit of ['/s\n::error::x', '/s\r', '/s\u0007'])
      assert.throws(
        () => validateGateConfig(withSignal('unit', unit)),
        /must not hold control characters/,
      );
    assert.throws(
      () => validateGateConfig(withSignal('label', 'Reads\n##[error]x')),
      /must not hold control characters/,
    );
    const ids = config().matched.signals.map((signal) => signal.id);
    const withIds = (badIds) => {
      const gate = config();
      gate.matched.signals = gate.matched.signals.map((signal, index) => ({
        ...signal,
        id: badIds[index],
      }));
      return gate;
    };
    assert.throws(
      () =>
        validateGateConfig(
          withIds(ids.map((id, index) => (index === 1 ? `${id}\n` : id))),
        ),
      /control characters|must list exactly/,
    );
  });

  it('flattened text forms no workflow command, modern or legacy, even from split fragments', () => {
    // Each fragment is harmless alone; joined onto one line they would spell
    // a command, so neutralizing happens after the join.
    const forged = [
      ':\n:error::forged',
      '#\r\n#[error]forged',
      '#\u0000##[warning]x',
      ':\u0007::set-output name=x::y',
      'tail:',
      ':add-mask::secret',
      ':::stop-commands::t',
      '###[group]z',
    ];
    const isCommand = (line) =>
      /^\s*(::|##\[)/.test(line) || line.includes('::') || line.includes('##[');
    for (const text of forged) {
      const line = logLine(text);
      assert.ok(!line.includes('\n') && !line.includes('\r'), line);
      assert.ok(!isCommand(line), line);
    }
    // Split across two errors that the log would print side by side.
    assert.ok(!isCommand(logLine(`${forged[4]}${forged[5]}`)));
    const crashed = side(cpus(STEADY));
    forged.forEach((error, index) => {
      if (index >= crashed.scenarios.length) return;
      crashed.scenarios[index] = {
        ...crashed.scenarios[index],
        status: 'error',
        error,
      };
    });
    const report = judgeMatched({
      baseline: side(cpus(STEADY)),
      candidate: crashed,
      config: matchedConfig(),
      pr: 1,
    });
    assert.equal(report.passed, false);
    const lines = matchedVerdictLines(report);
    assert.equal(lines[0], 'Retained worktrees matched gate: FAIL');
    for (const line of lines.slice(1)) {
      assert.ok(line.startsWith('  '), line);
      assert.ok(!isCommand(line), line);
    }
  });

  it('escapes Markdown and HTML in the step summary', () => {
    assert.equal(
      summaryText('a|b <img src=x> `c`\nd \\| e'),
      'a\\|b &lt;img src=x&gt; \\`c\\` d \\\\\\| e',
    );
    const crashed = side(cpus(STEADY));
    crashed.scenarios[0] = {
      ...crashed.scenarios[0],
      status: 'error',
      error: 'x | y\n<script>`z`</script>',
    };
    const gate = matchedConfig({
      signals: config().matched.signals.map((signal, index) =>
        index === 0 ? { ...signal, label: 'CPU | <b>', unit: '`%`' } : signal,
      ),
    });
    const summary = formatMatchedSummary(
      judgeMatched({
        baseline: side(cpus(STEADY)),
        candidate: crashed,
        config: gate,
        pr: 1,
      }),
    );
    assert.match(
      summary,
      /^- Error: candidate sample 1: retained-worktrees-idle failed: x \\| y &lt;script&gt;\\`z\\`&lt;\/script&gt;$/m,
    );
    assert.ok(!summary.includes('<script>'));
    // A clean run shows the table; a regression names the signal in text.
    const table = formatMatchedSummary(
      judgeMatched({
        baseline: side(cpus(STEADY)),
        candidate: side(cpus(HOT)),
        config: gate,
        pr: 1,
      }),
    );
    assert.match(table, /^\| CPU \\\| &lt;b&gt; \(\\`%\\`\) \| REGRESSED \| /m);
    assert.match(
      table,
      /^- Failed: CPU \\\| &lt;b&gt; REGRESSED \(p50 4 -> 6 \\`%\\`\)\./m,
    );
    assert.ok(!table.includes('<b>'));
  });

  it('a run that never created its output dir still prints FAIL, writes the report and exits non-zero', () => {
    const gateScript = fileURLToPath(
      new URL('./retained-worktrees-gate.mjs', import.meta.url),
    );
    const root = mkdtempSync(path.join(tmpdir(), 'retained-matched-'));
    try {
      const configPath = path.join(root, 'gate.json');
      writeFileSync(configPath, JSON.stringify(matchedConfig()));
      const out = path.join(root, 'missing-out');
      const run = (output, extra = []) =>
        spawnSync(
          process.execPath,
          [
            gateScript,
            'matched',
            '--dir',
            out,
            '--config',
            configPath,
            '--pr',
            '1',
            '--output',
            output,
            ...extra,
          ],
          {
            encoding: 'utf8',
            // Never the runner's own step files.
            env: {
              ...process.env,
              GITHUB_SERVER_URL: '',
              GITHUB_OUTPUT: path.join(root, 'github-output'),
              GITHUB_STEP_SUMMARY: path.join(root, 'step-summary'),
            },
          },
        );
      // compare.mjs's build preflight exits before creating $OUT.
      const missing = run(path.join(out, 'gate-report.json'));
      assert.equal(missing.status, 1, missing.stderr);
      assert.match(missing.stdout, /^Retained worktrees matched gate: FAIL$/m);
      assert.match(missing.stdout, /^ {2}Error: baseline: no result$/m);
      assert.equal(
        JSON.parse(readFileSync(path.join(out, 'gate-report.json'), 'utf8'))
          .passed,
        false,
      );
      // A write that still throws comes after the verdict.
      const blocker = path.join(root, 'file');
      writeFileSync(blocker, '');
      const unwritable = run(path.join(blocker, 'gate-report.json'));
      assert.equal(unwritable.status, 2);
      assert.match(
        unwritable.stdout,
        /^Retained worktrees matched gate: FAIL$/m,
      );
      assert.ok(!existsSync(path.join(blocker, 'gate-report.json')));
      // A bad flag combination is refused before any verdict is printed.
      for (const extra of [
        ['--note', 'x'],
        ['--side', 'candidate'],
        ['--record-baseline', '--run', '1'],
      ]) {
        const refused = run(path.join(out, 'refused.json'), extra);
        assert.equal(refused.status, 2, refused.stdout);
        assert.match(refused.stderr, /add --(record-baseline|side)/);
        assert.doesNotMatch(refused.stdout, /matched gate:|::error/);
        assert.ok(!existsSync(path.join(out, 'refused.json')));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('records the develop baseline only from a clean A/A run of one commit', () => {
    const run = (candidate = side(cpus(STEADY))) => {
      const sides = { baseline: side(cpus(STEADY)), candidate };
      return {
        sides,
        report: judgeMatched({ ...sides, config: matchedConfig() }),
      };
    };
    const { sides, report } = run();
    const record = developBaselineRecord(report, sides);
    assert.equal(record.commit, 'a'.repeat(40));
    assert.equal(record.samplesPerSide, 5);
    assert.equal(record.signals.mainCpuIdlePercent.candidate.p50, 4);
    assert.doesNotThrow(() =>
      validateGateConfig(matchedConfig({ baseline: record })),
    );
    // The run's own date and a host note survive a later recording.
    const finished = side(cpus(STEADY));
    finished.completedAt = '2026-11-17T23:10:00.000Z';
    const later = run(finished);
    const noted = developBaselineRecord(later.report, later.sides, {
      note: 'computer A, not a quiet host',
    });
    assert.equal(noted.measuredOn, '2026-11-17');
    assert.equal(noted.note, 'computer A, not a quiet host');
    assert.match(
      formatMatchedSummary(
        judgeMatched({
          ...later.sides,
          config: matchedConfig({ baseline: noted }),
        }),
      ),
      /Develop baseline: a{11} on 2026-11-17 \(darwin-arm64 Apple M2; computer A, not a quiet host\)/,
    );
    const other = run(side(cpus(STEADY), { commit: 'b'.repeat(40) }));
    assert.throws(
      () => developBaselineRecord(other.report, other.sides),
      /same checkout/,
    );
    const dirty = run(side(cpus(STEADY), { dirty: true }));
    assert.throws(
      () => developBaselineRecord(dirty.report, dirty.sides),
      /same checkout/,
    );
    const flagged = run(side(cpus(HOT)));
    assert.throws(
      () => developBaselineRecord(flagged.report, flagged.sides),
      /review the floors/,
    );
    assert.throws(() =>
      validateGateConfig(
        matchedConfig({ baseline: { ...record, commit: 'develop' } }),
      ),
    );
  });

  it('records the develop baseline from one clean side of a matched run, and refuses a dirty side, a wrong tier or a run with errors', () => {
    const develop = 'a'.repeat(40);
    const merge = 'b'.repeat(40);
    const run = (baseline, candidate = side(cpus(HOT), { commit: merge })) => {
      const sides = { baseline, candidate };
      return {
        sides,
        report: judgeMatched({ ...sides, config: matchedConfig() }),
      };
    };
    const record = (attempt, options = {}) =>
      developBaselineRecord(attempt.report, attempt.sides, {
        side: 'baseline',
        run: '44187923537',
        note: 'hosted macOS runner',
        ...options,
      });
    const finished = (result) => {
      result.completedAt = '2026-11-17T23:14:51.307Z';
      return result;
    };
    const clean = run(finished(side(cpus(STEADY), { commit: develop })));
    // The other side is a different commit and may even have regressed.
    assert.deepEqual(clean.report.failures, ['mainCpuIdlePercent']);
    const recorded = record(clean);
    assert.deepEqual(
      {
        commit: recorded.commit,
        side: recorded.side,
        pairedCommit: recorded.pairedCommit,
        run: recorded.run,
        measuredOn: recorded.measuredOn,
        samplesPerSide: recorded.samplesPerSide,
        cpu: recorded.signals.mainCpuIdlePercent,
      },
      {
        commit: develop,
        side: 'baseline',
        pairedCommit: merge,
        run: '44187923537',
        measuredOn: '2026-11-17',
        samplesPerSide: 5,
        cpu: {
          baseline: { p50: 4, p75: 4.1, max: 4.2 },
          candidate: { p50: 6, p75: 6.1, max: 6.2 },
        },
      },
    );
    assert.match(
      formatMatchedSummary(
        judgeMatched({
          ...clean.sides,
          config: matchedConfig({ baseline: recorded }),
        }),
      ),
      /Develop baseline: a{11} on 2026-11-17 \(darwin-arm64 Apple M2; hosted macOS runner\), the baseline side of run 44187923537 against b{11}, 5 samples per side, regressed; main CPU at idle p50 4%\./,
    );
    assert.throws(
      () =>
        validateGateConfig(
          matchedConfig({ baseline: { ...recorded, run: '' } }),
        ),
      /needs run/,
    );
    assert.throws(
      () =>
        validateGateConfig(
          matchedConfig({ baseline: { ...recorded, note: undefined } }),
        ),
      /needs a note/,
    );
    // CI's job summary links the run; the config keeps only its id.
    assert.match(
      formatMatchedSummary(
        judgeMatched({
          ...clean.sides,
          config: matchedConfig({ baseline: recorded }),
        }),
        { repositoryUrl: 'https://example.test/owner/repo' },
      ),
      /the baseline side of \[run 44187923537\]\(https:\/\/example\.test\/owner\/repo\/actions\/runs\/44187923537\) against b{11}/,
    );
    const url = 'https://example.test/owner/repo/actions/runs/44187923537';
    assert.throws(
      () =>
        validateGateConfig(
          matchedConfig({ baseline: { ...recorded, run: url } }),
        ),
      /needs run, the run's numeric id/,
    );
    assert.throws(
      () =>
        validateGateConfig(
          matchedConfig({ baseline: { ...recorded, run: 44187923537 } }),
        ),
      /needs run, the run's numeric id as a string/,
    );
    assert.throws(() => record(clean, { run: url }), /--side needs --run/);
    assert.throws(() => record(clean, { run: '0' }), /--side needs --run/);
    assert.throws(() => record(clean, { run: null }), /--side needs --run/);
    assert.throws(() => record(clean, { note: ' ' }), /--side needs --note/);
    assert.throws(() => record(clean, { side: 'develop' }), /--side must be/);
    assert.throws(
      () => record(run(side(cpus(STEADY), { commit: develop }))),
      /baseline side has no completedAt date/,
    );

    assert.throws(
      () => record(run(finished(side(cpus(STEADY), { dirty: true })))),
      /baseline side did not measure one clean commit/,
    );
    // A clean checkout whose launched bundle was built dirty is not clean.
    const rebuilt = finished(side(cpus(STEADY)));
    rebuilt.source.bundleIdentity = {
      status: 'mismatch',
      reasons: ['dirty-build'],
    };
    assert.throws(
      () => record(run(rebuilt)),
      /baseline side did not measure one clean commit/,
    );
    // Both sides on one commit is still an A/A run: REGRESSED is refused.
    assert.throws(
      () => record(run(finished(side(cpus(STEADY))), side(cpus(HOT)))),
      /Identical builds came out REGRESSED in mainCpuIdlePercent/,
    );
    assert.throws(
      () => record(run(side(cpus(STEADY), { worktrees: 110 }))),
      /Not a clean run: .*110 retained worktrees, expected 170/,
    );
    assert.throws(
      () => record(run(side(cpus(STEADY), { profile: 'baseline' }))),
      /Not a clean run: .*profile baseline, expected stress/,
    );
    assert.throws(
      () => record(run(side(cpus(STEADY.slice(0, 4))))),
      /Not a clean run: .*4 sample\(s\)/,
    );
    // An error anywhere in the run refuses it, even on the other side.
    const crashed = side(cpus(STEADY), { commit: merge });
    crashed.scenarios[1] = { ...crashed.scenarios[1], status: 'error' };
    assert.throws(
      () => record(run(side(cpus(STEADY)), crashed)),
      /Not a clean run: candidate sample 2/,
    );
  });
});

// CAN-9913: when the matched gate runs. The `workspace_state` filter is read
// as dorny/paths-filter reads it (js-yaml, then picomatch with `dot`), and a
// PR runs the gate when any changed path matches any entry.
const REPO = new URL('../../../../', import.meta.url);
const repoText = (path) => readFileSync(new URL(path, REPO), 'utf8');

function workspaceStateMatcher() {
  const filters = yaml.load(repoText('.github/filters/workspace-state.yml'));
  const patterns = filters.workspace_state.flat(Infinity);
  const matchers = patterns.map((pattern) => picomatch(pattern, { dot: true }));
  return (path) => matchers.some((match) => match(path));
}

// The W5 namespaces and their ownership rows, as W5 reads them at runtime
// (isW5DaemonHostingRequired, cold restore, record-port admission).
const W5_OWNERSHIP_ROWS = [
  'workspace_index',
  'workspace_manifest',
  'worktree_list',
].map((id) => ({
  id,
  transitionOwner: 'daemon',
  currentWriters: ['daemon', 'electron_main'],
  schemaVersion: 1,
  backupPolicy: 'required_before_flip',
  workPackage: 'W5',
  backupShape: 'namespace_backup',
}));

// The parameters each pinned decision takes. A decision may also take the
// evaluating host's platform last (CAN-7524, #12123); only then are the W5
// decisions pinned per platform, so nothing claims a platform the signature
// can't take. Any other new parameter fails until it is pinned here.
const W5_DECISION_PARAMETERS = {
  evaluateStorageWrite: ['namespaceId', 'writer', 'rows'],
  evaluateAdmittedWriter: ['namespaceId', 'writer', 'module', 'rows'],
  assertStorageWriteAllowed: ['namespaceId', 'writer', 'rows'],
};
const HOST_PLATFORM_PARAMETER = 'platform';
// Not passed (W5's callers today), each supported OS, and an unsupported one.
const NO_PLATFORM = Symbol('no platform');
const W5_HOST_PLATFORMS = [NO_PLATFORM, 'darwin', 'linux', 'win32', null];

// writer-authority.ts as a syntax tree, read the way TypeScript reads it.
const writerAuthorityTree = () =>
  ts.createSourceFile(
    WRITER_AUTHORITY,
    repoText(WRITER_AUTHORITY),
    ts.ScriptTarget.Latest,
    true,
  );

// An exported decision's parameter names, from its declaration. Only plain
// named parameters without a default are pinned; any other form fails.
function parameterNames(name, fn) {
  const declaration = writerAuthorityTree().statements.find(
    (statement) =>
      ts.isFunctionDeclaration(statement) && statement.name?.text === name,
  );
  assert.ok(declaration, `${name} is declared in writer-authority.ts`);
  const names = declaration.parameters.map((parameter) => {
    assert.ok(
      ts.isIdentifier(parameter.name) &&
        !parameter.initializer &&
        !parameter.dotDotDotToken,
      `${name}: a plain parameter (${parameter.getText()})`,
    );
    return parameter.name.text;
  });
  assert.equal(fn.length, names.length, `${name}: declared as imported`);
  return names;
}

// The platforms to pin `fn` on: each one when it takes a host platform,
// else only the call without one. Any other signature fails.
function pinnedPlatforms(name, fn) {
  const expected = W5_DECISION_PARAMETERS[name];
  const actual = parameterNames(name, fn);
  if (actual.length === expected.length) {
    assert.deepEqual(actual, expected, `${name} parameters`);
    return [NO_PLATFORM];
  }
  assert.deepEqual(
    actual,
    [...expected, HOST_PLATFORM_PARAMETER],
    `${name} takes a new parameter; pin the W5 decision for every value of it`,
  );
  return W5_HOST_PLATFORMS;
}

const withPlatform = (args, platform) =>
  platform === NO_PLATFORM ? args : [...args, platform];
const platformName = (platform) =>
  platform === NO_PLATFORM ? 'no platform' : String(platform);

// Only the daemon commits a W5 row; every other writer is refused.
const W5_WRITE_DECISIONS = {
  daemon: { allowed: true },
  electron_main: { allowed: false, reason: 'daemon_owned' },
  desktop_cli: { allowed: false, reason: 'daemon_owned' },
  renderer: { allowed: false, reason: 'daemon_owned' },
  utility_process: { allowed: false, reason: 'daemon_owned' },
  provider_native: { allowed: false, reason: 'daemon_owned' },
};

const WRITER_AUTHORITY =
  'packages/core-runtime/src/storage/writer-authority.ts';

// The globals the per-read decision could reach I/O, time, logging,
// promises or a stack through.
const READ_PATH_GLOBALS = new Set([
  'globalThis',
  'process',
  'console',
  'Date',
  'Promise',
  'performance',
  'fetch',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'queueMicrotask',
]);

// What the syntax tree shows: imports that are types only, no dynamic import
// or require, nothing async, and no global above captured at load time,
// where swapping it during a call would not reach it.
function staticReadPathEffects(tree) {
  const effects = [];
  const at = (node) => `${node.getText().split('\n')[0]}`;
  for (const statement of tree.statements) {
    if (ts.isImportDeclaration(statement)) {
      if (!statement.importClause?.isTypeOnly)
        effects.push(`runtime import: ${at(statement)}`);
    } else if (ts.isImportEqualsDeclaration(statement))
      effects.push(`runtime import: ${at(statement)}`);
    else if (ts.isExportDeclaration(statement)) {
      if (statement.moduleSpecifier && !statement.isTypeOnly)
        effects.push(`runtime re-export: ${at(statement)}`);
    } else if (ts.isExpressionStatement(statement))
      effects.push(`runs at load: ${at(statement)}`);
    else if (ts.isVariableStatement(statement))
      statement.forEachChild(function captured(node) {
        if (
          ts.isIdentifier(node) &&
          READ_PATH_GLOBALS.has(node.text) &&
          !(
            ts.isPropertyAccessExpression(node.parent) &&
            node.parent.name === node
          )
        )
          effects.push(`captured at load: ${node.text} in ${at(statement)}`);
        node.forEachChild(captured);
      });
  }
  tree.forEachChild(function walk(node) {
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === 'require'))
    )
      effects.push(`dynamic import: ${at(node)}`);
    if (
      ts.isAwaitExpression(node) ||
      ts.isYieldExpression(node) ||
      ts
        .getModifiers?.(node)
        ?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)
    )
      effects.push(`async: ${at(node)}`);
    node.forEachChild(walk);
  });
  return effects;
}

// Runs `decide` with every global in READ_PATH_GLOBALS that it could call
// (and Error, for a stack) replaced by a recorder, then puts each property
// back exactly as it was, an inherited one included.
function observeSideEffects(decide) {
  const effects = [];
  const record = (what) => effects.push(what);
  const OriginalDate = globalThis.Date;
  const OriginalError = globalThis.Error;
  class CountedDate extends OriginalDate {
    constructor(...args) {
      record('new Date');
      super(...args);
    }
    static now() {
      record('Date.now');
      return OriginalDate.now();
    }
  }
  const replacements = [
    ...[
      'setTimeout',
      'setInterval',
      'setImmediate',
      'queueMicrotask',
      'fetch',
    ].map((name) => [globalThis, name, () => record(name)]),
    [globalThis.performance, 'now', () => record('performance.now')],
    [globalThis, 'Date', CountedDate],
    [
      globalThis,
      'Error',
      function CountedError(...args) {
        record('new Error');
        return new OriginalError(...args);
      },
    ],
    [
      globalThis,
      'Promise',
      function CountedPromise() {
        record('new Promise');
      },
    ],
    [OriginalError, 'captureStackTrace', () => record('captureStackTrace')],
    ...[
      'emitWarning',
      'nextTick',
      'hrtime',
      'cpuUsage',
      'memoryUsage',
      'uptime',
      'getBuiltinModule',
      'binding',
    ].map((name) => [process, name, () => record(`process.${name}`)]),
    [process.stdout, 'write', () => record('stdout')],
    [process.stderr, 'write', () => record('stderr')],
    ...['log', 'info', 'warn', 'error', 'debug', 'trace'].map((name) => [
      console,
      name,
      () => record(`console.${name}`),
    ]),
  ];
  const saved = replacements.map(([owner, name]) => [
    owner,
    name,
    Object.getOwnPropertyDescriptor(owner, name),
  ]);
  try {
    for (const [owner, name, value] of replacements)
      Object.defineProperty(owner, name, {
        value,
        writable: true,
        configurable: true,
      });
    const result = decide();
    if (result !== null && typeof result?.then === 'function')
      record('thenable result');
    return { result, effects };
  } finally {
    for (const [owner, name, descriptor] of saved.reverse())
      if (descriptor) Object.defineProperty(owner, name, descriptor);
      else delete owner[name];
  }
}

function storageOwnershipRows() {
  const text = repoText(
    'packages/core-runtime/src/storage/storage-ownership.generated.ts',
  );
  const start = text.indexOf('export const STORAGE_OWNERSHIP = [');
  const end = text.indexOf('] as const satisfies', start);
  assert.ok(start >= 0 && end > start, 'STORAGE_OWNERSHIP literal found');
  return JSON.parse(text.slice(text.indexOf('[', start), end + 1));
}

describe('workspace-state filter: when the matched gate runs (CAN-9913)', () => {
  const matches = workspaceStateMatcher();

  it('runs for the W5 owner, its writers, the idle-path readers, the counters and the gate', () => {
    const kept = [
      'packages/core-runtime/src/node/w5/commit-log-file-store.ts',
      'packages/core-runtime/src/node/w5/storage-binding.ts',
      'packages/core-runtime/src/node/w5/workspace-metadata/daemon-binding.ts',
      // Main asks the write decision on every W5 read it routes
      // (isW5DaemonHostingRequired).
      'packages/core-runtime/src/storage/writer-authority.ts',
      'apps/core-daemon/src/w5-host.ts',
      'apps/core-daemon/src/w5-commit-log-worker.ts',
      'apps/desktop-app/src/main/lib/w5-flip-gate.ts',
      'apps/desktop-app/src/main/canopy-runtime/w5-read-cache.ts',
      'apps/desktop-app/src/main/canopy-runtime/electron-w5-record-port.ts',
      'apps/desktop-app/src/main/lib/workspace-persistence.ts',
      'apps/desktop-app/src/main/lib/worktree-list-repository.ts',
      'apps/desktop-app/src/main/lib/workspace-index-repository.ts',
      'apps/desktop-app/src/main/lib/workspace-manifest-repository.ts',
      'apps/desktop-app/src/main/lib/workspace-metadata-host.ts',
      'apps/desktop-app/src/main/ipc/desktop-session-snapshot.ts',
      'apps/desktop-app/src/main/lib/sidebar-items.ts',
      'packages/desktop-shared/src/node/work-counters.ts',
      '.github/filters/workspace-state.yml',
      '.github/workflows/desktop-perf-retained-worktrees-matched.yml',
      'apps/desktop-app/tests/performance/retained-worktrees-gate.json',
      'apps/desktop-app/tests/performance/retained-worktrees-gate.test.mjs',
    ];
    for (const path of kept) {
      assert.ok(matches(path), `${path} runs the gate`);
      // A renamed path would leave its entry matching nothing.
      assert.doesNotThrow(() => repoText(path), `${path} exists`);
    }
  });

  it('does not run for the generated ownership table, its manifest, W5 tests or daemon, protocol and backend changes', () => {
    const skipped = [
      'packages/core-runtime/src/storage/storage-ownership.generated.ts',
      'docs/planning/2026-07-31-desktop-core-daemon/artifacts/storage-ownership.yaml',
      'packages/core-runtime/src/node/w5/commit-log-file-store.test.ts',
      'apps/core-daemon/src/__tests__/daemon-w5.test.ts',
      'apps/core-daemon/src/bots.ts',
      'packages/protocol/src/agent-action-errors.ts',
      'apps/web/src/app/api/health/route.ts',
      // #12123 (pipeline definitions on core-daemon), whose only gate path
      // is writer-authority.ts: its files beside gate paths.
      'apps/core-daemon/src/daemon.ts',
      'apps/core-daemon/src/pipeline-definition-production.ts',
      'apps/core-daemon/src/resource-context-ports.ts',
      'apps/desktop-app/src/main/canopy-runtime/daemon-owner-identity.ts',
      'apps/desktop-app/src/main/canopy-runtime/desktop-runtime.ts',
      'apps/desktop-app/src/main/canopy-runtime/electron-daemon-owner.ts',
      'apps/desktop-app/src/main/lib/interrupted-work-recovery.ts',
      'apps/desktop-app/src/main/lib/resource-install-receipts.ts',
      'packages/core-runtime/src/node/resource-install-receipts-read.ts',
    ];
    for (const path of skipped)
      assert.ok(!matches(path), `${path} does not run the gate`);
  });

  it('pins the W5 ownership rows, so changing one edits this gate path', () => {
    const rows = storageOwnershipRows();
    // A W5 row that moves changes who commits the index, manifests and
    // lists (isW5DaemonHostingRequired). Update this pin in the same PR:
    // this file is a workspace_state path, so that PR runs the matched gate.
    // W5 code that reads another row is itself a gate path.
    for (const expected of W5_OWNERSHIP_ROWS)
      assert.deepEqual(
        rows.filter((row) => row.id === expected.id),
        [expected],
      );
    assert.ok(
      matches(
        'apps/desktop-app/tests/performance/retained-worktrees-gate.test.mjs',
      ),
      'this pin is a gate path',
    );
  });

  it('pins the write decision on each W5 row for every writer, through the real signatures', () => {
    const rows = storageOwnershipRows();
    // writer-authority.ts stays a gate path (main asks it on every W5 read
    // it routes, see the next test); these pins fail in minutes, before the gate, when
    // a change to it decides a W5 row differently for any writer, changes
    // the refusal W5 maps, or gives a decision a new input. W5 asks it over
    // the whole table (assertStorageWriteAllowed, isW5DaemonHostingRequired).
    const platforms = {
      evaluateStorageWrite: pinnedPlatforms(
        'evaluateStorageWrite',
        evaluateStorageWrite,
      ),
      evaluateAdmittedWriter: pinnedPlatforms(
        'evaluateAdmittedWriter',
        evaluateAdmittedWriter,
      ),
      assertStorageWriteAllowed: pinnedPlatforms(
        'assertStorageWriteAllowed',
        assertStorageWriteAllowed,
      ),
    };
    assert.deepEqual(
      [...STORAGE_WRITER_PRINCIPALS].sort(),
      Object.keys(W5_WRITE_DECISIONS).sort(),
      'every writer principal is pinned',
    );
    for (const { id } of W5_OWNERSHIP_ROWS)
      for (const [writer, expected] of Object.entries(W5_WRITE_DECISIONS)) {
        const at = (platform) =>
          `${id} by ${writer}, ${platformName(platform)}`;
        for (const platform of platforms.evaluateStorageWrite)
          assert.deepEqual(
            evaluateStorageWrite(...withPlatform([id, writer, rows], platform)),
            expected,
            at(platform),
          );
        // No W5 row names admitted writers, so a module changes nothing.
        for (const platform of platforms.evaluateAdmittedWriter)
          for (const module of [undefined, 'w5-host'])
            assert.deepEqual(
              evaluateAdmittedWriter(
                ...withPlatform([id, writer, module, rows], platform),
              ),
              expected,
              `${at(platform)} (${String(module)})`,
            );
        // W5 enforces through the assertion: it returns for the daemon and
        // throws the typed refusal W5 maps for everyone else.
        for (const platform of platforms.assertStorageWriteAllowed) {
          const assertion = () =>
            assertStorageWriteAllowed(
              ...withPlatform([id, writer, rows], platform),
            );
          if (expected.allowed) assert.doesNotThrow(assertion, at(platform));
          else
            assert.throws(
              assertion,
              (error) =>
                error instanceof StorageWriteRefusedError &&
                error instanceof Error &&
                error.name === 'StorageWriteRefusedError' &&
                error.namespaceId === id &&
                error.writer === writer &&
                error.reason === expected.reason,
              at(platform),
            );
        }
      }
  });

  it('pins the W5 read-path call shape: synchronous, no row read twice, none of the recorded calls', () => {
    // Main asks isW5DaemonHostingRequired (core-runtime w5/storage-binding.ts,
    // through w5-flip-gate.ts isW5DaemonFlipCompiled, uncached) on every W5
    // workspace and worktree read it routes (those not refused earlier as
    // another authority's, a legacy projection or an unroutable caller): three evaluateStorageWrite calls by the
    // daemon over the whole table, about 2 us. That cost is in the gate's
    // main CPU, which is why writer-authority.ts stays a gate path and the
    // gate is what measures it. As an early check, this pins the forms it
    // names: in the syntax tree, type-only imports, no dynamic import or
    // require, nothing async, no READ_PATH_GLOBALS captured at load; during
    // the call, no READ_PATH_GLOBALS call, new Date, new Error or stack
    // capture, a synchronous result, and no row read twice. Other added cost,
    // such as pure computation, is left to the gate.
    assert.deepEqual(
      staticReadPathEffects(writerAuthorityTree()),
      [],
      'writer-authority.ts: type-only imports, nothing async, no global captured at load',
    );

    const table = storageOwnershipRows();
    const rowReads = new Map();
    const rows = new Proxy(
      table.map((row) => Object.freeze({ ...row })),
      {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key))
            rowReads.set(key, (rowReads.get(key) ?? 0) + 1);
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const platforms = pinnedPlatforms(
      'evaluateStorageWrite',
      evaluateStorageWrite,
    );
    for (const platform of platforms)
      for (const { id } of W5_OWNERSHIP_ROWS) {
        rowReads.clear();
        const calls = observeSideEffects(() =>
          evaluateStorageWrite(...withPlatform([id, 'daemon', rows], platform)),
        );
        const at = `${id}, ${platformName(platform)}`;
        assert.deepEqual(calls.result, { allowed: true }, at);
        assert.deepEqual(calls.effects, [], `${at}: no side effects`);
        const reread = [...rowReads].filter(([, reads]) => reads > 1);
        assert.deepEqual(reread, [], `${at}: reads each row at most once`);
      }
  });
});

// CAN-9907: everything the gate prints goes through one log sink, and
// everything it writes to the step summary through one escaping builder, so
// no artifact, config or argv text can become a workflow command, a link, an
// image or a tag.
describe('retained-worktrees gate output is inert (CAN-9907)', () => {
  const ANNOTATIONS = [
    '::warning title=Retained-worktrees watched count::',
    '::error title=Retained worktrees matched gate::',
  ];
  const EVIL = '::error::forged\n##[error]legacy\r\n::add-mask::x';
  /** A line that the runner could read as a command it was not meant to. */
  const assertInert = (lines) => {
    for (const { line } of lines) {
      assert.ok(!/[\r\n]/.test(line), line);
      const annotation = ANNOTATIONS.find((prefix) => line.startsWith(prefix));
      if (annotation) continue;
      assert.ok(!line.includes('::') && !line.includes('##['), line);
    }
  };
  /**
   * Runs the CLI in process with the runner's step files pointed at a temp
   * dir, never the real ones, and returns what it printed and appended.
   */
  const capture = (argv) => {
    const lines = [];
    const write = logSink.write;
    const env = {
      GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
      GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY,
    };
    const stepDir = mkdtempSync(path.join(tmpdir(), 'retained-step-'));
    const githubOutput = path.join(stepDir, 'github-output');
    process.env.GITHUB_OUTPUT = githubOutput;
    process.env.GITHUB_STEP_SUMMARY = path.join(stepDir, 'step-summary');
    logSink.write = (stream, line) => lines.push({ stream, line });
    try {
      const status = runCli(argv);
      return {
        status,
        lines,
        githubOutput: existsSync(githubOutput)
          ? readFileSync(githubOutput, 'utf8')
          : null,
      };
    } finally {
      logSink.write = write;
      for (const [name, value] of Object.entries(env))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      rmSync(stepDir, { recursive: true, force: true });
    }
  };
  const withRoot = (body) => {
    const root = mkdtempSync(path.join(tmpdir(), 'retained-inert-'));
    try {
      return body(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const writeRun = (root, name, value) => {
    const file = path.join(root, name);
    writeFileSync(file, JSON.stringify(value));
    return file;
  };

  it('every byte printed goes through logSink, and a summary file takes the summary instead of the log', () =>
    withRoot((root) => {
      // Real stdout/stderr, with logSink's own writer left in place: whatever
      // reaches the streams must be exactly what logSink was asked to write.
      const streams = { out: [], err: [] };
      const sunk = [];
      const write = logSink.write;
      const writes = {
        out: process.stdout.write,
        err: process.stderr.write,
      };
      const runCaptured = (argv) => {
        streams.out.length = 0;
        streams.err.length = 0;
        sunk.length = 0;
        const env = {
          GITHUB_OUTPUT: process.env.GITHUB_OUTPUT,
          GITHUB_STEP_SUMMARY: process.env.GITHUB_STEP_SUMMARY,
        };
        // Never the runner's own step files.
        process.env.GITHUB_OUTPUT = path.join(root, 'github-output');
        process.env.GITHUB_STEP_SUMMARY = path.join(root, 'step-summary');
        logSink.write = (stream, line) => {
          sunk.push({ stream, line });
          write(stream, line);
        };
        process.stdout.write = (chunk) => streams.out.push(String(chunk));
        process.stderr.write = (chunk) => streams.err.push(String(chunk));
        try {
          return runCli(argv);
        } finally {
          process.stdout.write = writes.out;
          process.stderr.write = writes.err;
          logSink.write = write;
          for (const [name, value] of Object.entries(env))
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
      };
      const printed = (stream) =>
        sunk
          .filter((entry) => entry.stream === stream)
          .map(({ line }) => `${line}\n`)
          .join('');
      const assertAllSunk = (label) => {
        assert.equal(streams.out.join(''), printed('out'), label);
        assert.equal(streams.err.join(''), printed('err'), label);
        assertInert(sunk);
      };

      const gate = config();
      gate.flags = gate.flags.map((flag) => ({
        ...flag,
        reason: `${flag.reason} ${EVIL}`,
      }));
      const configPath = writeRun(root, 'gate.json', gate);
      const counts = [1, 1, 2].map((idleListCommits, index) =>
        writeRun(
          root,
          `counts-${index}.json`,
          run(withStaleSignal(phases({ idleListCommits }))),
        ),
      );
      const judge = ['judge', '--config', configPath, '--counts', ...counts];
      assert.ok([0, 1].includes(runCaptured(judge)));
      assertAllSunk('judge');
      assert.ok(sunk.some(({ line }) => line.startsWith(ANNOTATIONS[0])));
      assert.ok(
        sunk.some(({ line }) => line.startsWith('## Retained-worktrees gate:')),
      );
      // With --summary the summary goes to the file, not the log.
      const summaryPath = path.join(root, 'summary.md');
      runCaptured([...judge, '--summary', summaryPath]);
      assertAllSunk('judge --summary');
      assert.ok(!sunk.some(({ line }) => line.startsWith('## ')));
      assert.match(
        readFileSync(summaryPath, 'utf8'),
        /^## Retained-worktrees gate: /,
      );

      const matchedConfigPath = writeRun(root, 'matched.json', matchedConfig());
      const crashed = side(cpus(STEADY));
      crashed.scenarios[0] = {
        ...crashed.scenarios[0],
        status: 'error',
        error: EVIL,
      };
      const dir = path.join(root, 'matched');
      mkdirSync(dir);
      writeRun(dir, 'baseline.json', side(cpus(STEADY)));
      writeRun(dir, 'candidate.json', crashed);
      const matched = ['matched', '--dir', dir, '--config', matchedConfigPath];
      // A clean run with a regression: the verdict and its ::error annotation.
      const regressedDir = path.join(root, 'regressed');
      mkdirSync(regressedDir);
      writeRun(regressedDir, 'baseline.json', side(cpus(STEADY)));
      writeRun(regressedDir, 'candidate.json', side(cpus(HOT)));
      assert.equal(
        runCaptured([
          'matched',
          '--dir',
          regressedDir,
          '--config',
          matchedConfigPath,
          '--pr',
          '1',
        ]),
        1,
      );
      assertAllSunk('matched regression');
      assert.deepEqual(
        sunk.filter(({ line }) => line.startsWith('::')),
        [
          {
            stream: 'out',
            line: '::error title=Retained worktrees matched gate::Regressed signals: mainCpuIdlePercent',
          },
        ],
      );
      assert.ok(
        sunk.some(
          ({ line }) => line === 'Retained worktrees matched gate: FAIL',
        ),
      );
      for (const argv of [
        matched,
        [...matched, '--record-baseline'],
        [...matched, '--note', EVIL],
        ['matched-args', '--config', matchedConfigPath],
        ['calibrate'],
        [`nope${EVIL}`],
      ]) {
        runCaptured(argv);
        assertAllSunk(argv.join(' '));
        assert.ok(sunk.length > 0, argv.join(' '));
      }

      // The successful calibrate and baseline-recording paths print too.
      const calibration = path.join(root, 'calibration.json');
      assert.equal(runCaptured(['calibrate', '--output', calibration]), 0);
      assertAllSunk('calibrate --output');
      assert.match(sunk.at(-1).line, /^\[perf\] calibration: [\d.]+ ms$/);
      assert.ok(existsSync(calibration));
      const cleanDir = path.join(root, 'clean');
      mkdirSync(cleanDir);
      writeRun(cleanDir, 'baseline.json', side(cpus(STEADY)));
      writeRun(cleanDir, 'candidate.json', side(cpus(STEADY)));
      const recordConfig = writeRun(root, 'record.json', matchedConfig());
      assert.equal(
        runCaptured([
          'matched',
          '--dir',
          cleanDir,
          '--config',
          recordConfig,
          '--record-baseline',
          '--note',
          `quiet host ${EVIL.replaceAll(/[\r\n]/g, ' ')}`,
        ]),
        0,
      );
      assertAllSunk('matched --record-baseline');
      assert.match(
        sunk.at(-1).line,
        /^\[perf\] recorded the develop baseline in /,
      );
      assert.equal(
        JSON.parse(readFileSync(recordConfig, 'utf8')).matched.baseline.commit,
        'a'.repeat(40),
      );
    }));

  it('a flag reason in the judge warning and the fallback summary is inert', () =>
    withRoot((root) => {
      const gate = config();
      gate.flags = gate.flags.map((flag) => ({
        ...flag,
        reason: `${flag.reason} ${EVIL} [x](https://e.example) <b>`,
      }));
      const configPath = writeRun(root, 'gate.json', gate);
      const counts = [1, 1, 2].map((idleListCommits, index) =>
        writeRun(
          root,
          `counts-${index}.json`,
          run(withStaleSignal(phases({ idleListCommits }))),
        ),
      );
      const { status, lines, githubOutput } = capture([
        'judge',
        '--config',
        configPath,
        '--counts',
        ...counts,
      ]);
      // Written to the temp step output, never the runner's real file.
      assert.equal(githubOutput, 'flagged=true\n');
      assert.ok([0, 1].includes(status), String(status));
      assertInert(lines);
      const warning = lines.find(({ line }) => line.startsWith(ANNOTATIONS[0]));
      assert.ok(warning, 'the flagged count warns');
      assert.match(
        warning.line,
        /::error::forged%0A##\[error\]legacy%0D%0A::add-mask::x/,
      );
      // The fallback summary went to the log as plain lines.
      assert.ok(
        lines.some(({ line }) => line === '## Retained-worktrees gate: pass') ||
          lines.some(({ line }) => line === '## Retained-worktrees gate: FAIL'),
      );
      assert.ok(lines.some(({ line }) => line.includes(': :error: :forged')));
    }));

  it('a thrown artifact error and the matched fallback summary are inert, and the CLI exits 2', () =>
    withRoot((root) => {
      const configPath = writeRun(root, 'gate.json', matchedConfig());
      const before = readFileSync(configPath, 'utf8');
      const crashed = side(cpus(STEADY));
      crashed.scenarios[0] = {
        ...crashed.scenarios[0],
        status: 'error',
        error: `${EVIL} ![i](https://e.example/i.png)`,
      };
      writeRun(root, 'baseline.json', side(cpus(STEADY)));
      writeRun(root, 'candidate.json', crashed);
      // Recording from a run with errors throws with the artifact's text.
      const recorded = capture([
        'matched',
        '--dir',
        root,
        '--config',
        configPath,
        '--record-baseline',
      ]);
      assert.equal(recorded.status, 2);
      assertInert(recorded.lines);
      const thrown = recorded.lines.filter(({ stream }) => stream === 'err');
      assert.equal(thrown.length, 1);
      assert.match(
        thrown[0].line,
        /^Not a clean run: .*: :error: :forged # #\[error\]legacy : :add-mask: :x/,
      );
      assert.equal(readFileSync(configPath, 'utf8'), before);
      // Judged without a summary file, the summary is printed, inert.
      const judged = capture([
        'matched',
        '--dir',
        root,
        '--config',
        configPath,
        '--pr',
        '1',
      ]);
      assert.equal(judged.status, 1);
      assertInert(judged.lines);
      assert.ok(
        judged.lines.some(({ line }) =>
          line.startsWith('- Error: candidate sample 1:'),
        ),
      );
    }));

  it('refuses every bad --record-baseline combination before judging, printing or writing', () =>
    withRoot((root) => {
      const configPath = writeRun(root, 'gate.json', matchedConfig());
      const before = readFileSync(configPath, 'utf8');
      writeRun(root, 'baseline.json', side(cpus(STEADY)));
      writeRun(root, 'candidate.json', side(cpus(STEADY)));
      const output = path.join(root, 'out', 'report.json');
      const summary = path.join(root, 'summary.md');
      const refusals = [
        [['--note', 'quiet host'], /add --record-baseline/],
        [['--side', 'candidate'], /add --record-baseline/],
        [['--run', '1'], /add --record-baseline/],
        [['--record-baseline', '--run', '1'], /add --side/],
        [
          ['--record-baseline', '--side', 'left', '--run', '1', '--note', 'h'],
          /--side must be one of/,
        ],
        [
          ['--record-baseline', '--side', 'candidate', '--note', 'h'],
          /--side needs --run/,
        ],
        [
          [
            '--record-baseline',
            '--side',
            'candidate',
            '--run',
            '0',
            '--note',
            'h',
          ],
          /--side needs --run/,
        ],
        [
          ['--record-baseline', '--side', 'candidate', '--run', 'x1'],
          /--side needs --run/,
        ],
        [
          ['--record-baseline', '--side', 'candidate', '--run', '12'],
          /--side needs --note/,
        ],
        [['--record-baseline', '--note', 'tbd'], /not a placeholder/],
        [['--record-baseline', '--note', 'quiet\nhost'], /control characters/],
        [['--pr', '0'], /--pr needs a PR number/],
      ];
      for (const [extra, pattern] of refusals) {
        const { status, lines } = capture([
          'matched',
          '--dir',
          root,
          '--config',
          configPath,
          '--output',
          output,
          '--summary',
          summary,
          ...extra,
        ]);
        assert.equal(status, 2, extra.join(' '));
        assert.deepEqual(
          lines.map(({ stream }) => stream),
          ['err'],
          extra.join(' '),
        );
        assert.match(lines[0].line, pattern);
        assert.ok(!existsSync(output) && !existsSync(summary), extra.join(' '));
        assert.equal(readFileSync(configPath, 'utf8'), before);
      }
    }));

  // Rendered with GFM (tables, autolink literals, strikethrough), as
  // GitHub renders the step summary.
  const render = (markdown) =>
    micromark(markdown, {
      allowDangerousHtml: true,
      extensions: [gfm()],
      htmlExtensions: [gfmHtml()],
    });
  const decode = (html) =>
    html
      .replace(/<\/?code>/g, '')
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&quot;', '"')
      .replaceAll('&amp;', '&');
  const RENDERED = /<(a|em|strong|del|img|i|b)\b/;

  const watchedSummary = (root, flags, name = 'summary.md') => {
    const gate = { ...config(), flags };
    const configPath = writeRun(root, 'gate.json', gate);
    const counts = [1, 1, 2].map((idleListCommits, index) =>
      writeRun(
        root,
        `counts-${index}.json`,
        run(withStaleSignal(phases({ idleListCommits }))),
      ),
    );
    const summaryPath = path.join(root, name);
    const judged = capture([
      'judge',
      '--config',
      configPath,
      '--counts',
      ...counts,
      '--summary',
      summaryPath,
    ]);
    assert.equal(judged.status, 0);
    return readFileSync(summaryPath, 'utf8');
  };

  it('code in the step summary shows as typed, renders nothing, and never needs a fence the renderer rejects', () =>
    withRoot((root) => {
      // cmark-gfm reads a backtick string longer than 80 as text.
      const longestRun = (text) =>
        (text.match(/`+/g) ?? []).reduce(
          (max, run) => Math.max(max, run.length),
          0,
        );
      const ticks = (count) => '`'.repeat(count);
      const values = [
        'plain.key',
        'a|b',
        'a\\|b',
        '\\\\|x',
        '\\|',
        'end\\',
        '|',
        'one ` tick',
        'two `` ticks ``` three',
        '`leading',
        'trailing`',
        '`both`',
        ' padded ',
        '   ',
        '\u00a0edge\u3000',
        // CommonMark removes one ASCII space at each end even when
        // everything between them is another kind of whitespace.
        ...Array.from(
          '\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff',
          (space) => ` ${space} `,
        ),
        ' lead|trail ',
        '``|`',
        '[x](https://e.example) <b> &amp;',
        '*click*|https://example.test',
        'www.example.com | *label*',
        '~~x~~|y',
        '__b__ **s** _e_ ~t~ <i>h</i> http://x.test/a|b',
        ...[15, 16, 79, 80, 200].map(
          (count) => `*x* ${ticks(count)} https://example.test ~~y~~`,
        ),
        `${ticks(80)}*x*${ticks(80)}`,
        `a${ticks(100_000)}b`,
      ];

      // Table cells: each value is a watched count's metric in the nightly
      // judge's summary.
      const summary = watchedSummary(
        root,
        values.map((metric, index) => ({
          metric,
          above: 1,
          reason: `reason ${index}`,
        })),
      );
      assert.ok(
        longestRun(summary) <= MAX_CODE_FENCE && MAX_CODE_FENCE < 80,
        `fence ${longestRun(summary)}`,
      );
      const html = render(summary);
      const watched = html.slice(html.indexOf('<h3>Watched counts</h3>'));
      const table = watched.slice(0, watched.indexOf('</table>'));
      const rows = Array.from(
        table.slice(table.indexOf('<tbody>')).matchAll(/<tr>([\s\S]*?)<\/tr>/g),
        ([, row]) =>
          Array.from(row.matchAll(/<td>([\s\S]*?)<\/td>/g), ([, cell]) => cell),
      );
      assert.equal(rows.length, values.length);
      rows.forEach((cells, index) => {
        const label = `value ${index}`;
        // No pipe ended the code cell early.
        assert.equal(cells.length, 5, label);
        assert.doesNotMatch(cells[0], /<(?!\/?code>)/, label);
        assert.ok(decode(cells[0]) === values[index], label);
        assert.equal(cells[4], `reason ${index}`, label);
      });
      assert.doesNotMatch(table, RENDERED);

      // Text: each value is the scenario, in the matched summary's first line.
      for (const [index, scenario] of values.entries()) {
        const gateConfig = matchedConfig();
        gateConfig.scenario = scenario;
        const matchedSummary = path.join(root, `matched-${index}.md`);
        capture([
          'matched',
          '--dir',
          path.join(root, 'none'),
          '--config',
          writeRun(root, `matched-${index}.json`, gateConfig),
          '--summary',
          matchedSummary,
        ]);
        const text = readFileSync(matchedSummary, 'utf8');
        assert.ok(longestRun(text) <= MAX_CODE_FENCE, `text ${index}`);
        const paragraph = render(text).match(/<p>([\s\S]*?), profile /)?.[1];
        assert.ok(paragraph !== undefined, `text ${index}`);
        assert.doesNotMatch(paragraph, RENDERED, `text ${index}`);
        assert.doesNotMatch(paragraph, /<(?!\/?code>)/, `text ${index}`);
        assert.ok(decode(paragraph) === scenario, `text ${index}`);
      }
    }));

  it('keeps the step summary under 1 MiB across watched counts and marks truncation', () =>
    withRoot((root) => {
      const flags = [1, 2, 3].map((index) => ({
        metric: `metric ${index} ${'`'.repeat(100_000)} *end* https://example.test`,
        above: 1,
        reason: 'watch',
      }));
      const summary = watchedSummary(root, flags);
      const limit = 1024 * 1024;
      assert.ok(
        Buffer.byteLength(summary) < limit,
        `${Buffer.byteLength(summary)} bytes`,
      );
      const html = render(summary);
      assert.doesNotMatch(html, RENDERED);
      const text = decode(html);
      for (const { metric } of flags) assert.ok(text.includes(metric));

      // Keep the verdict and complete rows even when the UTF-8 bytes of
      // the reasons push the document over the limit.
      const large = watchedSummary(
        root,
        flags.map((flag) => ({
          ...flag,
          reason: '界'.repeat(100_000),
        })),
        'large.md',
      );
      assert.ok(
        Buffer.byteLength(large) < limit,
        `${Buffer.byteLength(large)} bytes`,
      );
      assert.equal(large.split('\n', 1)[0], summary.split('\n', 1)[0]);
      const truncated = render(large);
      assert.doesNotMatch(truncated, RENDERED);
      assert.match(truncated, /<p>[^<]*truncated/i);
    }));

  it('marks a truncated value and keeps the following watched count', () =>
    withRoot((root) => {
      const summary = watchedSummary(root, [
        { metric: '`'.repeat(600_000), above: 1, reason: 'large' },
        { metric: 'next', above: 1, reason: 'still here' },
      ]);
      assert.ok(Buffer.byteLength(summary) < 1024 * 1024);
      const html = render(summary);
      assert.match(html, /truncated/i);
      assert.ok(decode(html).includes('<td>next</td>'));
    }));

  it('the step summary shows artifact errors and flag reasons as inert text', () =>
    withRoot((root) => {
      const value =
        'https://example.test/a www.example.test me@example.test *italic* _also_ **bold** __strong__ ~~gone~~ <b> ![i](https://example.test) &amp; | `code`';
      const reason = render(
        watchedSummary(root, [
          { metric: 'idle.listCommits', above: 0, reason: value },
        ]),
      );

      const crashed = side(cpus(STEADY));
      crashed.scenarios[0] = {
        ...crashed.scenarios[0],
        status: 'error',
        error: value,
      };
      writeRun(root, 'baseline.json', side(cpus(STEADY)));
      writeRun(root, 'candidate.json', crashed);
      const summaryPath = path.join(root, 'matched.md');
      const judged = capture([
        'matched',
        '--dir',
        root,
        '--pr',
        '1',
        '--config',
        writeRun(root, 'matched.json', matchedConfig()),
        '--summary',
        summaryPath,
      ]);
      assert.equal(judged.status, 1);
      const error = render(readFileSync(summaryPath, 'utf8'));
      assert.doesNotMatch(reason + error, RENDERED);
      assert.ok(decode(reason).includes(`<td>${value}</td>`));
      assert.ok(decode(reason).includes(`above 0: ${value}</li>`));
      assert.ok(decode(error).includes(`failed: ${value}</li>`));
    }));

  // GitHub's cmark-gfm autolinks a URL or www. run even after `\:` or
  // `www\.`; only a code span keeps it from becoming a link.
  const URL_LIKE = /[a-z]+:\/\/|www\./i;
  const assertNoBareUrl = (html, label) =>
    assert.doesNotMatch(
      decode(html.replace(/<code>[\s\S]*?<\/code>/g, ' ')),
      URL_LIKE,
      label,
    );

  it('URL-like text in the step summary sits in code spans, so GitHub cannot autolink it', () =>
    withRoot((root) => {
      const value =
        'see https://a.test/x, http://b.test HTTPS://C.TEST/Y www.d.test Www.e.test [l](https://f.test) <https://g.test> ftp://h.test/p|q xhttps://u@i.test `t`https://j.test~ wwww.k.test';
      const reason = render(
        watchedSummary(root, [
          { metric: 'idle.listCommits', above: 0, reason: value },
        ]),
      );
      const crashed = side(cpus(STEADY));
      crashed.scenarios[0] = {
        ...crashed.scenarios[0],
        status: 'error',
        error: value,
      };
      writeRun(root, 'baseline.json', side(cpus(STEADY)));
      writeRun(root, 'candidate.json', crashed);
      const summaryPath = path.join(root, 'matched.md');
      const judged = capture([
        'matched',
        '--dir',
        root,
        '--pr',
        '1',
        '--config',
        writeRun(root, 'matched.json', matchedConfig()),
        '--summary',
        summaryPath,
      ]);
      assert.equal(judged.status, 1);
      const error = render(readFileSync(summaryPath, 'utf8'));
      assertNoBareUrl(reason, 'table cell');
      assertNoBareUrl(error, 'list item');
      assert.doesNotMatch(reason + error, RENDERED);
      // Still shown exactly as typed, and the pipe did not split the cell.
      assert.ok(decode(reason).includes(`<td>${value}</td>`));
      assert.ok(decode(reason).includes(`above 0: ${value}</li>`));
      assert.ok(decode(error).includes(`failed: ${value}</li>`));
    }));

  it('a value cut at the cap never splits a surrogate pair into U+FFFD', () =>
    withRoot((root) => {
      const cap = 128 * 1024;
      // The emoji straddles the cap, so it is dropped whole; the second
      // value's emoji ends exactly at the cap, so it is kept whole.
      const straddles = `${'a'.repeat(cap - 1)}😀tail`;
      const fits = `${'b'.repeat(cap - 2)}😀tail`;
      const summary = watchedSummary(root, [
        { metric: straddles, above: 1, reason: straddles },
        { metric: fits, above: 1, reason: fits },
      ]);
      assert.ok(!summary.includes('�'), 'no replacement character');
      const text = decode(render(summary));
      assert.ok(!text.includes('�'), 'no replacement character');
      assert.ok(text.includes(`${'a'.repeat(cap - 1)}… (value truncated)`));
      assert.ok(!text.includes(`${'a'.repeat(cap - 1)}😀`));
      assert.ok(text.includes(`${'b'.repeat(cap - 2)}😀… (value truncated)`));
    }));

  const MIB = 1024 * 1024;
  const NOTICE = '\nSummary truncated to fit the 1 MiB step limit.\n';
  /**
   * A summary file that earlier steps already filled to `bytes`, ending in
   * a newline unless `trailingNewline` is false.
   */
  const prefilled = (root, name, bytes, { trailingNewline = true } = {}) => {
    const file = path.join(root, name);
    const line = `${'x'.repeat(1023)}\n`;
    const rest = bytes % 1024;
    const tail = trailingNewline
      ? rest > 0
        ? `${'y'.repeat(rest - 1)}\n`
        : ''
      : 'y'.repeat(rest);
    writeFileSync(file, line.repeat(Math.floor(bytes / 1024)) + tail);
    return file;
  };
  /** Runs `body` while statSync of `file` fails with `code`. */
  const withStatError = (file, code, body) => {
    const statSync = fs.statSync;
    fs.statSync = (target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(file))
        throw Object.assign(new Error(`${code}: stat ${file}`), { code });
      return statSync(target, ...rest);
    };
    syncBuiltinESMExports();
    try {
      return body();
    } finally {
      fs.statSync = statSync;
      syncBuiltinESMExports();
    }
  };
  /** Runs `body` while closeSync of a descriptor opened for `file` fails with `code`. */
  const withCloseError = (file, code, body) => {
    const openSync = fs.openSync;
    const closeSync = fs.closeSync;
    const targetPath = path.resolve(file);
    const tracked = new Set();
    let failed = 0;
    fs.openSync = (target, ...rest) => {
      const fd = openSync(target, ...rest);
      if (path.resolve(String(target)) === targetPath) tracked.add(fd);
      return fd;
    };
    fs.closeSync = (fd) => {
      if (tracked.delete(fd)) {
        closeSync(fd);
        failed += 1;
        throw Object.assign(new Error(`${code}: close ${file}`), { code });
      }
      return closeSync(fd);
    };
    syncBuiltinESMExports();
    try {
      const result = body();
      assert.ok(failed > 0, `expected closeSync to fail for ${file}`);
      return result;
    } finally {
      fs.openSync = openSync;
      fs.closeSync = closeSync;
      syncBuiltinESMExports();
    }
  };
  const SUMMARY_COMMANDS = [
    {
      name: 'judge',
      verdict: '## Retained-worktrees gate: pass',
      status: 0,
      into: (root, file, extra = []) => judgeInto(root, file, extra),
    },
    {
      name: 'matched',
      verdict: '## Retained-worktrees matched gate: FAIL',
      status: 1,
      into: (root, file, extra = []) => crashedMatched(root, file, extra),
    },
  ];
  const verdictLogged = (result, verdict) =>
    result.lines.some(
      ({ stream, line }) => stream === 'out' && line === verdict,
    ) &&
    result.lines.some(
      ({ stream, line }) =>
        stream === 'err' &&
        line.startsWith('::warning title=Retained-worktrees step summary::'),
    );
  const judgeInto = (root, summaryPath, extra = []) => {
    const flags = [1, 2, 3].map((index) => ({
      metric: `metric ${index}`,
      above: 1,
      reason: `${index} ${'界'.repeat(60_000)}`,
    }));
    const configPath = writeRun(root, 'gate.json', { ...config(), flags });
    const counts = [1, 1, 2].map((idleListCommits, index) =>
      writeRun(
        root,
        `counts-${index}.json`,
        run(withStaleSignal(phases({ idleListCommits }))),
      ),
    );
    return capture([
      'judge',
      '--config',
      configPath,
      '--counts',
      ...counts,
      '--summary',
      summaryPath,
      ...extra,
    ]);
  };
  const crashedMatched = (root, summaryPath, extra = []) => {
    const crashed = side(cpus(STEADY));
    crashed.scenarios[0] = {
      ...crashed.scenarios[0],
      status: 'error',
      error: 'crashed',
    };
    writeRun(root, 'baseline.json', side(cpus(STEADY)));
    writeRun(root, 'candidate.json', crashed);
    return capture([
      'matched',
      '--dir',
      root,
      '--pr',
      '1',
      '--config',
      writeRun(root, 'matched.json', matchedConfig()),
      '--summary',
      summaryPath,
      ...extra,
    ]);
  };

  it('counts the bytes already in the step summary file against the 1 MiB limit', () =>
    withRoot((root) => {
      // Some room: the file stays within 1 MiB, verdict first, then whole
      // lines and the notice.
      const before = MIB - 200_000;
      const partial = prefilled(root, 'partial.md', before);
      assert.equal(judgeInto(root, partial).status, 0);
      const total = readFileSync(partial);
      assert.ok(total.length <= MIB, `${total.length} bytes`);
      const appended = total.subarray(before).toString('utf8');
      assert.match(
        appended.split('\n', 1)[0],
        /^## Retained-worktrees gate: pass$/,
      );
      assert.ok(appended.endsWith(NOTICE), 'truncation notice');
      assert.ok(!appended.includes('�'), 'no character was split');

      // Near full: the file never passes 1 MiB. The verdict line goes in
      // with the notice when both fit, alone when only it fits, and when
      // not even the verdict fits the file is left exactly as it was and
      // the verdict goes to the log.
      const commands = [
        {
          name: 'judge',
          verdict: '## Retained-worktrees gate: pass',
          status: 0,
          into: judgeInto,
        },
        {
          name: 'matched',
          verdict: '## Retained-worktrees matched gate: FAIL',
          status: 1,
          into: crashedMatched,
        },
      ];
      for (const { name, verdict, status, into } of commands) {
        const verdictBytes = Buffer.byteLength(`${verdict}\n`);
        const noticeBytes = Buffer.byteLength(NOTICE);
        const cases = [
          { left: 10, appended: '' },
          { left: 0, appended: '' },
          { left: -5, appended: '' },
          { left: verdictBytes - 1, appended: '' },
          { left: verdictBytes, appended: `${verdict}\n` },
          {
            left: verdictBytes + noticeBytes - 1,
            appended: `${verdict}\n`,
          },
          {
            left: verdictBytes + noticeBytes,
            appended: `${verdict}\n${NOTICE}`,
          },
        ];
        for (const { left, appended } of cases) {
          const label = `${name}, ${left} bytes left`;
          const before = MIB - left;
          const file = prefilled(root, `${name}-${left}.md`, before);
          const original = readFileSync(file);
          const result = into(root, file);
          assert.equal(result.status, status, label);
          const total = readFileSync(file);
          assert.ok(
            total.length <= Math.max(MIB, before),
            `${label}: ${total.length} bytes`,
          );
          assert.ok(total.subarray(0, before).equals(original), label);
          assert.equal(
            total.subarray(before).toString('utf8'),
            appended,
            label,
          );
          if (appended === '') {
            // The verdict reaches the log instead, with a warning.
            assert.ok(
              result.lines.some(
                ({ stream, line }) => stream === 'out' && line === verdict,
              ),
              label,
            );
            assert.ok(
              result.lines.some(
                ({ stream, line }) =>
                  stream === 'err' &&
                  line.startsWith(
                    '::warning title=Retained-worktrees step summary::',
                  ),
              ),
              label,
            );
          }
        }
      }

      // A missing file has no bytes yet; the whole summary fits.
      const fresh = path.join(root, 'fresh.md');
      assert.equal(judgeInto(root, fresh).status, 0);
      assert.ok(!readFileSync(fresh, 'utf8').includes('truncated'));
    }));

  it('a step summary file whose size cannot be read gets nothing appended; the verdict goes to the log', () =>
    withRoot((root) => {
      for (const { name, verdict, status, into } of SUMMARY_COMMANDS) {
        // 10 bytes left: summing from 0 would take the file past 1 MiB.
        const before = MIB - 10;
        const file = prefilled(root, `${name}-stat-error.md`, before);
        const original = readFileSync(file);
        const result = withStatError(file, 'EIO', () => into(root, file));
        assert.equal(result.status, status, name);
        const total = readFileSync(file);
        assert.ok(total.length <= MIB, `${name}: ${total.length} bytes`);
        assert.ok(total.equals(original), `${name}: unchanged`);
        assert.ok(verdictLogged(result, verdict), name);
        if (name === 'judge')
          assert.equal(result.githubOutput, 'flagged=false\n');
      }
    }));

  it('a closeSync failure on the step summary read descriptor falls back without dropping outputs or exit code', () =>
    withRoot((root) => {
      for (const { name, verdict, status, into } of SUMMARY_COMMANDS) {
        for (const [tag, before] of [
          ['room', 100],
          ['near-limit', MIB - 10],
        ]) {
          const label = `${name} (${tag})`;
          const file = prefilled(root, `${name}-close-${tag}.md`, before);
          const original = readFileSync(file);
          const outputPath = path.join(root, `${name}-close-${tag}.json`);
          const result = withCloseError(file, 'EIO', () =>
            into(root, file, ['--output', outputPath]),
          );
          assert.equal(result.status, status, label);
          const total = readFileSync(file);
          assert.ok(total.length <= MIB, `${label}: ${total.length} bytes`);
          assert.ok(total.equals(original), `${label}: unchanged`);
          assert.ok(verdictLogged(result, verdict), label);
          assert.ok(
            result.lines.some(
              ({ stream, line }) =>
                stream === 'err' &&
                line.includes('Could not read the step summary'),
            ),
            label,
          );
          assert.equal(
            JSON.parse(readFileSync(outputPath, 'utf8')).passed,
            status === 0,
            label,
          );
          if (name === 'judge')
            assert.equal(result.githubOutput, 'flagged=false\n', label);
        }
      }
      // Genuine output write errors still exit 2 after a closeSync fallback.
      const blocker = path.join(root, 'output-blocker');
      writeFileSync(blocker, '');
      const file = prefilled(root, 'judge-close-bad-output.md', 100);
      const failedWrite = withCloseError(file, 'EIO', () =>
        judgeInto(root, file, ['--output', path.join(blocker, 'report.json')]),
      );
      assert.equal(failedWrite.status, 2);
      assert.equal(failedWrite.githubOutput, 'flagged=false\n');
    }));

  it('starts the verdict on its own line when the summary file does not end in a newline, within 1 MiB', () =>
    withRoot((root) => {
      for (const { name, verdict, status, into } of SUMMARY_COMMANDS) {
        const verdictBytes = Buffer.byteLength(`${verdict}\n`);
        const cases = [
          // Plenty of room: the newline goes in before the verdict.
          { left: 200_000, starts: `\n${verdict}\n` },
          // The added newline counts: the verdict alone no longer fits.
          { left: verdictBytes, appended: '' },
          { left: verdictBytes + 1, appended: `\n${verdict}\n` },
        ];
        for (const { left, appended, starts } of cases) {
          const label = `${name}, ${left} bytes left`;
          const before = MIB - left;
          const file = prefilled(root, `${name}-nonl-${left}.md`, before, {
            trailingNewline: false,
          });
          const original = readFileSync(file);
          assert.notEqual(original.at(-1), 0x0a, label);
          const result = into(root, file);
          assert.equal(result.status, status, label);
          const total = readFileSync(file);
          assert.ok(total.length <= MIB, `${label}: ${total.length} bytes`);
          assert.ok(total.subarray(0, before).equals(original), label);
          const added = total.subarray(before).toString('utf8');
          if (starts) assert.ok(added.startsWith(starts), label);
          else assert.equal(added, appended, label);
          if (appended === '') assert.ok(verdictLogged(result, verdict), label);
        }
      }

      // An empty file gets no leading newline.
      const empty = path.join(root, 'empty.md');
      writeFileSync(empty, '');
      assert.equal(judgeInto(root, empty).status, 0);
      assert.match(
        readFileSync(empty, 'utf8'),
        /^## Retained-worktrees gate: pass\n/,
      );
    }));

  it('a step summary that cannot be appended is a warning: the verdict, report, output and exit code stand', () =>
    withRoot((root) => {
      const unwritable = path.join(root, 'missing-dir', 'summary.md');
      const judged = judgeInto(root, unwritable, [
        '--output',
        path.join(root, 'judge.json'),
      ]);
      assert.equal(judged.status, 0);
      assert.equal(
        JSON.parse(readFileSync(path.join(root, 'judge.json'), 'utf8')).passed,
        true,
      );
      // GITHUB_OUTPUT is still set (these made-up metrics flag nothing).
      assert.equal(judged.githubOutput, 'flagged=false\n');
      const warning = judged.lines.filter(
        ({ stream, line }) =>
          stream === 'err' &&
          line.startsWith('::warning title=Retained-worktrees step summary::'),
      );
      assert.equal(warning.length, 1);
      assert.ok(warning[0].line.includes('missing-dir'));
      // The verdict still reaches the log.
      assert.ok(
        judged.lines.some(
          ({ stream, line }) =>
            stream === 'out' && line === '## Retained-worktrees gate: pass',
        ),
      );

      const matched = crashedMatched(root, unwritable, [
        '--output',
        path.join(root, 'matched-report.json'),
      ]);
      assert.equal(matched.status, 1);
      assert.equal(
        JSON.parse(readFileSync(path.join(root, 'matched-report.json'), 'utf8'))
          .passed,
        false,
      );
      assert.ok(
        matched.lines.some(
          ({ stream, line }) =>
            stream === 'err' &&
            line.startsWith(
              '::warning title=Retained-worktrees step summary::',
            ),
        ),
      );
    }));

  it('escapes links, images, entities, pipes and backticks in every summary value', () => {
    const evil =
      'a [x](https://e.example) ![i](https://e.example/i.png) &lt; | `c` <b>';
    const inert = (summary) => {
      assert.ok(!summary.includes('[x](') && !summary.includes('![i]('));
      assert.ok(!summary.includes('&lt; |') && !summary.includes('<b>'));
      assert.ok(!summary.includes('`c`'));
      // An unescaped [text](target) or HTML tag would render.
      assert.doesNotMatch(summary, /(?<!\\)\[[^\]]*(?<!\\)\]\(/);
      assert.doesNotMatch(summary, /<[a-z]/i);
    };
    // URLs are code spans: GitHub autolinks them even with `\\:` escaped.
    const escaped =
      'a \\[x\\]\\(`https://e.example`\\) \\!\\[i\\]\\(`https://e.example/i.png`\\) &amp;lt; \\| \\`c\\` &lt;b&gt;';
    assert.equal(summaryText(evil), escaped);

    // Matched: scenario, profile, commit text, baseline verdict, follow-up.
    const report = judgeMatched({
      baseline: side(cpus(STEADY)),
      candidate: side(cpus(HOT)),
      config: matchedConfig({ acceptedRegressions: [accepted({ pr: 1 })] }),
      pr: 1,
    });
    assert.ok(report.signals[0].accepted);
    report.scenario = evil;
    report.profile = evil;
    report.builds.candidate = evil;
    report.signals[0].accepted = {
      ...report.signals[0].accepted,
      followUp: { ticket: evil, due: evil },
    };
    report.developBaseline = { ...report.developBaseline, verdict: evil };
    report.notes = [evil];
    const matchedSummary = formatMatchedSummary(report, {
      repositoryUrl: 'https://github.com/o/r',
    });
    // The scenario is a code span, where nothing renders: its fence is
    // longer than the backtick run inside, and outside a table a pipe needs
    // no escape.
    const scenarioSpan = `\`\`${evil}\`\``;
    assert.ok(matchedSummary.includes(`${scenarioSpan}, profile`));
    inert(matchedSummary.replace(scenarioSpan, '`scenario`'));
    assert.match(matchedSummary, /profile a \\\[x/);
    assert.match(matchedSummary, /follow-up a \\\[x.* due a \\\[x/);
    assert.match(matchedSummary, /samples per side, a \\\[x/);
    assert.match(matchedSummary, /^- Note: a \\\[x/m);

    // Nightly judge: errors, failures, flag reasons and CPU run errors.
    const counts = [1, 1, 2].map((idleListCommits) =>
      run(withStaleSignal(phases({ idleListCommits }))),
    );
    const nightly = judgeGate({
      counts,
      config: config(),
      inputs: inputsFor(counts[0]),
    });
    nightly.errors = [evil];
    nightly.failures = [evil];
    nightly.flags = nightly.flags.map((flag) => ({ ...flag, reason: evil }));
    nightly.cpu = {
      ...nightly.cpu,
      outcome: 'reported',
      gate: evil,
      phase: evil,
      phases: { [evil]: { median: 1, min: 1, max: 1 } },
      errors: [evil],
    };
    const gateSummary = formatGateSummary(nightly);
    inert(gateSummary);
    assert.match(gateSummary, /^- Failed: a \\\[x/m);
    assert.match(gateSummary, /^- CPU run error: a \\\[x/m);
    assert.ok(gateSummary.includes(`- Error: ${escaped}`));
  });
});
