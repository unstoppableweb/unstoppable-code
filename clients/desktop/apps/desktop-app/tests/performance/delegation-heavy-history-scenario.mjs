// `delegation-heavy-history` (CAN-7166): startup and scope open with about
// 1 GiB of delegation records in 17 worktree scopes, one near 500 MiB.
import { expect } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { require as tsRequire } from 'tsx/cjs/api';
import {
  assertDelegationEligibility,
  DELEGATION_HEAVY_HISTORY_WORKLOAD_VERSION,
} from './profiles.mjs';
import {
  delegationHeavyHistoryOptions,
  delegationHistoryFixtureResultText,
  delegationHistoryFixtureTaskDescription,
  delegationHistoryStorePath,
  ensureDelegationHeavyHistoryTemplate,
  assertSeededFile,
  installDelegationHeavyHistory,
  planDelegationHeavyHistory,
  resolveDelegationHistoryPaths,
  seedDelegationHistoryFormat4,
  writeDelegationRepairCheckpoint,
} from './delegation-heavy-history-fixture.mjs';
import {
  startDelegationHistoryRssSampler,
  summarizeDelegationHistoryRss,
} from './delegation-history-rss.mjs';

const { isolatedMainLogPath } = tsRequire(
  '../../src/main/lib/async-main-log-sink.ts',
  import.meta.url,
);
const REPAIR_COMPLETED_LINE = '[delegation-startup-repair] completed';
const REPAIR_LOG_PREFIX =
  /^\[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}\.\d{3})\] \[info\][ \t]+$/;
const REPAIR_TIMEOUT_MS = 240_000;
const REPAIR_POLL_MS = 250;
const SHELL_TIMEOUT_MS = 60_000;
const PREEXISTING_PREFIX = 'perf-existing-';
const CHAT_CREATED_AT = '2026-10-01T12:00:00.000Z';
const READY_MARKER_PREFIX = 'DELEGATION_HISTORY_READY';
const ROOTS_TIMEOUT_MS = 240_000;
const CHILD_STREAM_TIMEOUT_MS = 30_000;

export const DELEGATION_HEAVY_HISTORY_TYPING_CHARACTERS = 48;

function readyMarker(worktreeId) {
  return `${READY_MARKER_PREFIX} ${worktreeId} chat rendered from seeded storage.`;
}

function seededTab(id, title, worktreeId) {
  return {
    id,
    title,
    createdAt: CHAT_CREATED_AT,
    providerType: 'claude',
    messages: [
      {
        id: `${id}-assistant-1`,
        role: 'assistant',
        timestamp: Date.parse(CHAT_CREATED_AT),
        blocks: [{ type: 'text', text: readyMarker(worktreeId) }],
      },
    ],
  };
}

/** Keep the largest scope outside the default worktree. */
function scopeStorageKeys(count, defaultStorageKey) {
  const ids = [];
  for (let index = 1; index < count; index += 1)
    ids.push(`${PREEXISTING_PREFIX}${String(index).padStart(3, '0')}`);
  ids.push(defaultStorageKey);
  return ids;
}

const SCOPE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Read the worktree manifest version, 1 if absent, or null if unreadable. */
export function chatStoreFormat(userDataDir, projectId, worktreeId) {
  if (!SCOPE_ID_PATTERN.test(projectId) || !SCOPE_ID_PATTERN.test(worktreeId))
    throw new Error('Delegation history scope ids must be plain ids');
  const manifestPath = delegationHistoryStorePath(
    userDataDir,
    projectId,
    worktreeId,
    'chat-storage-manifests',
  );
  if (!existsSync(manifestPath)) return 1;
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return Number.isInteger(manifest?.version) ? manifest.version : null;
  } catch {
    return null;
  }
}

function version3ScopeFormats(userDataDir, scopes) {
  return Object.fromEntries(
    scopes
      .filter((scope) => scope.versions.v3 > 0)
      .map((scope) => [
        scope.worktreeId,
        chatStoreFormat(userDataDir, scope.projectId, scope.worktreeId),
      ]),
  );
}

export function assertVersion3ScopesFormat4(formats, point) {
  const notFormat4 = Object.entries(formats).filter(
    ([, format]) => format !== 4,
  );
  if (notFormat4.length > 0)
    throw new Error(
      `Version 3 scopes are not format 4 ${point}: ${JSON.stringify(Object.fromEntries(notFormat4))}`,
    );
}

function withoutFiles(scope) {
  return Object.fromEntries(
    Object.entries(scope).filter(([key]) => key !== 'files'),
  );
}

export async function prepareDelegationHeavyHistory(
  userDataDir,
  helpers,
  {
    releaseLike = false,
    fixtureOptions,
    templateCacheDirectory,
    showWindow,
  } = {},
) {
  assertDelegationEligibility({
    scenarios: [SCENARIO],
    releaseLike,
    showWindow,
  });
  const options = delegationHeavyHistoryOptions(fixtureOptions);
  const seed = helpers.seedWorkspace(userDataDir);
  const defaultCheckout = seed.workspaces[0]?.worktreePath;
  if (!defaultCheckout)
    throw new Error('Delegation history has no default worktree checkout');
  // The seeded legacy worktree row keeps the checkout name as its storage
  // key. Its derived UUID is the renderer's navigation id.
  const defaultWorktreeStorageKey = path.basename(defaultCheckout);
  const scopeCount = options.scopeSizesMiB.length;
  const seeded = helpers.seedPreexistingWorktrees(
    userDataDir,
    scopeCount,
    seed,
  );
  if (seeded !== scopeCount)
    throw new Error(
      `Delegation history needs ${scopeCount} worktrees; the fixture has ${seeded}`,
    );
  const scopes = scopeStorageKeys(scopeCount, defaultWorktreeStorageKey).map(
    (worktreeId) => ({ projectId: helpers.workspaceId, worktreeId }),
  );
  const template = ensureDelegationHeavyHistoryTemplate(
    templateCacheDirectory,
    options,
    scopes,
  );
  const manifest = template.manifest;
  const paths = resolveDelegationHistoryPaths(userDataDir, manifest, scopes);
  const largestIndex = manifest.scopes.reduce(
    (best, scope, index) =>
      scope.bytes > manifest.scopes[best].bytes ? index : best,
    0,
  );
  const largest = manifest.scopes[largestIndex];
  const largestWorktreeId = scopes[largestIndex].worktreeId;
  // Model a prior complete repair pass with records older than its cutoff.
  const cutoffMs = Date.now() - 60_000;
  installDelegationHeavyHistory(
    template,
    paths.runsDirectories,
    cutoffMs,
    userDataDir,
  );
  writeDelegationRepairCheckpoint(userDataDir, paths.checkpoint, cutoffMs);
  const rootChatIds = Object.keys(largest.roots).sort();
  const plan = planDelegationHeavyHistory(options, scopes);
  const child = plan[largestIndex].records.find(({ version }) => version === 3);
  if (!child)
    throw new Error(
      'Largest delegation history scope needs a version 3 child stream',
    );
  const childStream = {
    projectId: largest.projectId,
    worktreeId: largestWorktreeId,
    chatId: child.chatId,
    delegationId: child.delegationId,
    runGeneration: 1,
    limit: 1,
  };
  // The largest scope shows every root in the picker. Other format-4 scopes
  // need a parent tab for each stream. The default chat carries the ready marker.
  for (const scope of manifest.scopes) {
    const { scopeIndex, projectId, worktreeId } = scope;
    const streamParents = plan[scopeIndex].records
      .filter((record) => record.version === 3)
      .map((record) => record.chatId);
    const parentIds =
      scopeIndex === largestIndex
        ? rootChatIds
        : [...new Set(streamParents)].sort();
    const tabs = parentIds.map((chatId, index) =>
      seededTab(
        chatId,
        `Delegation history root ${index + 1} chat`,
        worktreeId,
      ),
    );
    if (worktreeId === defaultWorktreeStorageKey) {
      tabs.unshift(
        seededTab(
          'perf-delegation-typing-chat',
          'Delegation history startup chat',
          worktreeId,
        ),
      );
    }
    if (scope.versions.v3 > 0) {
      await seedDelegationHistoryFormat4(userDataDir, plan[scopeIndex], tabs);
    } else if (tabs.length > 0) {
      const checkedPath = paths.chatFile(projectId, worktreeId);
      const { filePath } = helpers.seedWorktreeChat({
        userDataDir,
        filePath: checkedPath,
        workspaceId: projectId,
        worktreeId,
        exclusive: true,
        tabs,
      });
      assertSeededFile(userDataDir, filePath, checkedPath);
    }
  }
  const formatsAfterPrepare = version3ScopeFormats(
    userDataDir,
    manifest.scopes,
  );
  assertVersion3ScopesFormat4(formatsAfterPrepare, 'after prepare');
  return {
    defaultWorktreeId: helpers.defaultWorktreeId,
    defaultWorktreeStorageKey,
    largestWorktreeId,
    childStream,
    rootChatIds,
    userDataDir,
    options,
    manifest: { ...manifest, scopes: manifest.scopes.map(withoutFiles) },
    largest: withoutFiles(largest),
    // Discovery admits a scope only when it holds a version 3 record.
    expectedDiscovered: manifest.scopes.filter((scope) => scope.versions.v3 > 0)
      .length,
    totalBytes: manifest.scopes.reduce((sum, scope) => sum + scope.bytes, 0),
    formatsAfterPrepare,
  };
}

function readRepairSummary(userDataDir) {
  const logPath = isolatedMainLogPath(userDataDir);
  if (!existsSync(logPath)) return null;
  const log = readFileSync(logPath, 'utf8');
  const start = log.indexOf(REPAIR_COMPLETED_LINE);
  if (start < 0) return null;
  // The logger can print the summary object over several lines; read it to
  // its closing brace, and keep polling until that brace is written.
  const end = log.indexOf('}', start);
  if (end < 0) return null;
  const lineStart = log.lastIndexOf('\n', start) + 1;
  const timestamp = REPAIR_LOG_PREFIX.exec(log.slice(lineStart, start));
  if (!timestamp)
    throw new Error('Startup repair completion has no log timestamp');
  // launchCanopy sets TZ=UTC for main. electron-log formats the producer
  // timestamp before the async sink writes the line.
  const isoTimestamp = `${timestamp[1]}T${timestamp[2]}Z`;
  const completedAtEpochMs = Date.parse(isoTimestamp);
  if (
    !Number.isFinite(completedAtEpochMs) ||
    new Date(completedAtEpochMs).toISOString() !== isoTimestamp
  )
    throw new Error(`Invalid startup repair log timestamp: ${isoTimestamp}`);
  const block = log.slice(start, end + 1);
  const field = (name) => {
    const match = new RegExp(`${name}["']?:\\s*(\\d+)`).exec(block);
    if (!match) throw new Error(`Repair summary has no ${name}: ${block}`);
    return Number(match[1]);
  };
  return {
    discovered: field('discovered'),
    repaired: field('repaired'),
    skipped: field('skipped'),
    failed: field('failed'),
    durationMs: field('durationMs'),
    completedAtEpochMs,
  };
}

async function withTimeout(promise, remainingMs, message, signal) {
  let timer;
  let onAbort;
  try {
    // The race handles a late rejection from evaluate even if the timer wins.
    return await Promise.race([
      new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
        const rejectTimeout = () => reject(new Error(message));
        if (remainingMs <= 0) rejectTimeout();
        else timer = setTimeout(rejectTimeout, remainingMs);
      }),
      promise,
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export function startDelegationHistoryRepairCapture(
  supervisedTreePid,
  fixture,
) {
  const rssSampler = startDelegationHistoryRssSampler(supervisedTreePid);
  const controller = new AbortController();
  const attached = Promise.withResolvers();
  const result = waitForRepairSummary(fixture.userDataDir, attached.promise, {
    rssSampler,
    signal: controller.signal,
  });
  // Shell or launch setup can fail before the scenario awaits the capture.
  void result.catch(() => {});
  return {
    result,
    attachElectronApp: attached.resolve,
    async stop() {
      controller.abort();
      await Promise.all([rssSampler.stop(), result.catch(() => {})]);
    },
  };
}

/**
 * Poll without IPC until completion, then take the final OS RSS and Browser
 * metrics under the same deadline as the polls.
 */
export async function waitForRepairSummary(
  userDataDir,
  electronApp,
  {
    rssSampler,
    timeoutMs = REPAIR_TIMEOUT_MS,
    signal,
    timeOrigin = performance.timeOrigin,
  },
) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    signal?.throwIfAborted();
    const summary = readRepairSummary(userDataDir);
    if (summary) {
      const observedAt = performance.now();
      const repairEndedAtMs = summary.completedAtEpochMs - timeOrigin;
      const repairStartedAtMs = repairEndedAtMs - summary.durationMs;
      const remainingMs = deadline - performance.now();
      const finalRssDeadline = AbortSignal.timeout(
        Math.max(0, Math.ceil(remainingMs)),
      );
      const capture = await withTimeout(
        rssSampler.stop({
          finalSample: true,
          signal: signal
            ? AbortSignal.any([signal, finalRssDeadline])
            : finalRssDeadline,
        }),
        remainingMs,
        'Startup repair timed out while stopping main-process RSS sampling',
        signal,
      );
      const rss = summarizeDelegationHistoryRss(capture, {
        repairStartedAtMs,
        repairEndedAtMs,
        observedAt,
      });
      const browser = await withTimeout(
        Promise.resolve(electronApp).then((app) => {
          signal?.throwIfAborted();
          return mainProcessBrowserMetrics(app, summary.completedAtEpochMs);
        }),
        deadline - performance.now(),
        'Startup repair timed out while reading final main-process memory',
        signal,
      );
      if (browser.pid !== rss.pid)
        throw new Error(
          `RSS sampler PID ${rss.pid} does not match Electron Browser PID ${browser.pid}`,
        );
      return {
        summary,
        observedAt,
        repairStartedAtMs,
        repairEndedAtMs,
        rss,
        browserPid: browser.pid,
        peakKib:
          Number.isFinite(browser.peakWorkingSetSize) &&
          browser.peakWorkingSetSize > 0
            ? browser.peakWorkingSetSize
            : rss.peakKib,
      };
    }
    const pollDelay = Math.min(REPAIR_POLL_MS, deadline - performance.now());
    if (pollDelay > 0) await delay(pollDelay, undefined, { signal });
  }
  throw new Error('Startup repair timed out before reporting completion');
}

async function mainProcessBrowserMetrics(electronApp, completedAtEpochMs) {
  const { metrics, timezoneOffsetMinutes } = await electronApp.evaluate(
    ({ app }, completedAt) => ({
      timezoneOffsetMinutes: new Date(completedAt).getTimezoneOffset(),
      metrics: app
        .getAppMetrics()
        .filter((metric) => metric.type === 'Browser')
        .map((metric) => ({
          pid: metric.pid,
          peakWorkingSetSize: metric.memory?.peakWorkingSetSize,
        })),
    }),
    completedAtEpochMs,
  );
  if (timezoneOffsetMinutes !== 0)
    throw new Error(
      `Startup repair log requires UTC in Electron main (offset ${timezoneOffsetMinutes} min)`,
    );
  if (metrics.length !== 1)
    throw new Error(`Expected one Browser process, found ${metrics.length}`);
  return metrics[0];
}

export async function verifyDelegationHistoryChildStream({
  page,
  fixture,
  counters,
}) {
  const target = fixture.childStream;
  const label = `Seeded format-4 child stream ${target.delegationId} in ${target.worktreeId}`;
  const pageResult = await withTimeout(
    page.evaluate(
      (request) => window.api.managedDelegation.transcriptPage(request),
      target,
    ),
    CHILD_STREAM_TIMEOUT_MS,
    `${label} read timed out`,
  );
  if (!pageResult?.ok)
    throw new Error(
      `${label} is unreadable: ${pageResult?.error ?? 'no transcript page'}`,
    );
  if (
    pageResult.runGeneration !== target.runGeneration ||
    pageResult.snapshot?.delegationId !== target.delegationId ||
    pageResult.snapshot?.status !== 'completed'
  )
    throw new Error(
      `${label} did not return the expected completed generation`,
    );
  const text = delegationHistoryFixtureResultText(target.delegationId);
  if (
    !pageResult.items?.some(
      (item) => item.type === 'text' && item.text === text,
    )
  )
    throw new Error(`${label} did not return the seeded result text`);
  if (
    pageResult.task?.description !==
    delegationHistoryFixtureTaskDescription(target.delegationId)
  )
    throw new Error(`${label} did not return the seeded task description`);
  counters.childStreamCheck = {
    worktreeId: target.worktreeId,
    delegationId: target.delegationId,
    runGeneration: target.runGeneration,
    status: pageResult.snapshot.status,
  };
}

const SCENARIO = 'delegation-heavy-history';
// innerText keeps a line break between the row's title and its detail line;
// textContent would join a title's digits to the count.
const ROOT_COUNT_TEXT = /(?:^|\s)(\d+) subagents?\b/m;

function visibleChatPanel(page) {
  return page.locator('[data-testid="panel-content-chat"]:visible');
}

async function waitForReadyMarker(page, worktreeId) {
  await expect(
    visibleChatPanel(page).getByText(readyMarker(worktreeId)),
  ).toBeVisible({ timeout: ROOTS_TIMEOUT_MS });
}

/** Read root IDs and counts, or return undefined while a count is pending. */
async function rootRows(page) {
  const rows = page
    .getByTestId('subagents-root-menu')
    .locator('[data-testid^="subagents-root-option-"]');
  const count = await rows.count();
  const result = {};
  for (let index = 0; index < count; index += 1) {
    const row = rows.nth(index);
    const testId = await row.getAttribute('data-testid');
    const match = ROOT_COUNT_TEXT.exec(await row.innerText());
    if (!testId || !match) return undefined;
    result[testId.slice('subagents-root-option-'.length)] = Number(match[1]);
  }
  return result;
}

async function openSubagentsAndReadRoots(page, helpers, expectedRoots) {
  await helpers.openPanelAddMenu(page, 'group-chat');
  await page.getByTestId('panel-add-menu-item-subagents').click();
  const picker = page.getByTestId('subagents-root-picker');
  await expect(picker).toBeVisible({ timeout: ROOTS_TIMEOUT_MS });
  await picker.click();
  const expectedCount = Object.keys(expectedRoots).length;
  let rows;
  await expect
    .poll(
      async () => {
        rows = await rootRows(page);
        return rows ? Object.keys(rows).length : -1;
      },
      { timeout: ROOTS_TIMEOUT_MS, intervals: [100] },
    )
    .toBe(expectedCount);
  await helpers.nextPaint(page);
  return rows;
}

export function assertRepairSummary(summary, fixture) {
  if (
    summary.discovered !== fixture.expectedDiscovered ||
    summary.repaired !== 0 ||
    summary.skipped !== 0 ||
    summary.failed !== 0
  )
    throw new Error(
      `Startup repair summary differs from the fixture: ${JSON.stringify(summary)}, expected discovered=${fixture.expectedDiscovered} repaired=0 skipped=0 failed=0`,
    );
}

export function assertRoots(expectedRoots, actualRoots) {
  const expectedKeys = Object.keys(expectedRoots).sort();
  const actualKeys = Object.keys(actualRoots).sort();
  if (
    expectedKeys.length !== actualKeys.length ||
    expectedKeys.some(
      (key, index) =>
        key !== actualKeys[index] || expectedRoots[key] !== actualRoots[key],
    )
  )
    throw new Error(
      `Largest scope roots differ from the fixture manifest (${actualKeys.length} of ${expectedKeys.length} chats)`,
    );
}

export function assertTypingBurst(tasks, kind) {
  const bursts = tasks.filter((task) => task.kind === kind);
  const [burst] = bursts;
  if (
    bursts.length !== 1 ||
    burst.status !== 'ok' ||
    burst.diagnostic === true ||
    !Number.isInteger(burst.characters) ||
    burst.characters <= 0
  )
    throw new Error(
      `Expected one completed typing burst with characters for ${kind}`,
    );
}

const kibToMib = (value) => (Number.isFinite(value) ? value / 1024 : null);

/** Exclude a journey that ended on a paint timeout from comparison. */
export function incompleteJourneyError(error) {
  if (!(error instanceof Error) || error.name !== 'RendererPaintTimeoutError')
    return error;
  return new Error(
    `${SCENARIO}: a paint timeout ended the journey before every required phase finished (${error.message}); the sample is not comparable`,
    { cause: error },
  );
}

export async function runDelegationHeavyHistory(context, helpers) {
  try {
    return await runJourney(context, helpers);
  } catch (error) {
    throw incompleteJourneyError(error);
  }
}

async function runJourney(context, helpers) {
  const { page, app, tasks, fixture, launchStartedAt, launchCapture } = context;
  await app.waitForShell({ timeout: SHELL_TIMEOUT_MS });
  const shellReadyMs = performance.now() - launchStartedAt;

  await app.selectWorktree(fixture.defaultWorktreeId);
  await waitForReadyMarker(page, fixture.defaultWorktreeStorageKey);
  const launch = await launchCapture.result;
  const { summary, observedAt } = launch;
  const repairCompletedMs = observedAt - launchStartedAt;
  assertRepairSummary(summary, fixture);
  const formatsAtRepairCompleted = version3ScopeFormats(
    fixture.userDataDir,
    fixture.manifest.scopes,
  );
  assertVersion3ScopesFormat4(
    formatsAtRepairCompleted,
    'at the startup repair completed line',
  );
  await context.startRecurringProbes?.();

  // The first Subagents roots read runs with a cold app cache.
  const worktreeId = fixture.largestWorktreeId;
  await helpers.recordTask(
    tasks,
    'delegation_history_scope_open',
    async () => {
      await app.selectWorktree(worktreeId);
      await waitForReadyMarker(page, worktreeId);
      await helpers.nextPaint(page);
    },
    { worktreeId },
  );
  const selectToPaintMs = tasks.at(-1).durationMs;
  let roots;
  await helpers.recordTask(
    tasks,
    'delegation_history_roots',
    async () => {
      roots = await openSubagentsAndReadRoots(
        page,
        helpers,
        fixture.largest.roots,
      );
    },
    { worktreeId },
  );
  const rootsReplyMs = tasks.at(-1).durationMs;
  assertRoots(fixture.largest.roots, roots);
  const formatsAfterRoots = version3ScopeFormats(
    fixture.userDataDir,
    fixture.manifest.scopes,
  );
  assertVersion3ScopesFormat4(formatsAfterRoots, 'after the roots read');

  await page.keyboard.press('Escape');
  await page
    .getByTestId(`panel-tab-panel-chat-${fixture.rootChatIds[0]}`)
    .click();
  await waitForReadyMarker(page, worktreeId);
  const characters = DELEGATION_HEAVY_HISTORY_TYPING_CHARACTERS;
  const typing = await helpers.recordTask(
    tasks,
    'type_after_scope_open',
    () =>
      helpers.typeDraftAndWaitForPaint(page, {
        scenario: SCENARIO,
        iteration: 1,
        characters,
      }),
    { characters },
  );
  helpers.applyTypingBurstMetrics(tasks.at(-1), typing);
  assertTypingBurst(tasks, 'type_after_scope_open');

  tasks.timings.delegation_history = {
    shell_ready_ms: shellReadyMs,
    repair_completed_ms: repairCompletedMs,
    repair_pass_ms: summary.durationMs,
    scope_open_select_to_paint_ms: selectToPaintMs,
    scope_open_roots_reply_ms: rootsReplyMs,
  };
  tasks.timings.launch = {
    main_max_sampled_working_set_mb: kibToMib(launch.rss.maxSampledKib),
    main_working_set_after_repair_observed_mb: kibToMib(
      launch.rss.finalSample.rssKib,
    ),
    ...(Number.isFinite(launch.peakKib)
      ? { main_peak_working_set_mb: kibToMib(launch.peakKib) }
      : {}),
  };
  return {
    workloadVersion: DELEGATION_HEAVY_HISTORY_WORKLOAD_VERSION,
    fixtureGeneratorVersion: fixture.manifest.generatorVersion,
    fixtureOptions: fixture.options,
    fixtureScopes: fixture.manifest.scopes.length,
    fixtureBytes: fixture.totalBytes,
    largestScopeBytes: fixture.largest.bytes,
    largestScopeRecords: fixture.largest.records,
    repairSummary: summary,
    chatStoreFormats: {
      afterPrepare: fixture.formatsAfterPrepare,
      atRepairCompleted: formatsAtRepairCompleted,
      afterRoots: formatsAfterRoots,
    },
    mainMemorySamples: launch.rss.samples.length,
    mainProcessRss: {
      pid: launch.rss.pid,
      browserPid: launch.browserPid,
      samplerStartedAt: launch.rss.samplerStartedAt,
      repairStartedAtMs: launch.repairStartedAtMs,
      repairEndedAtMs: launch.repairEndedAtMs,
      repairObservedAt: observedAt,
      repairObservationDelayMs: observedAt - launch.repairEndedAtMs,
      finalSampleAt: launch.rss.finalSample.atMs,
      finalSampleDelayFromRepairEndMs:
        launch.rss.finalSample.atMs - launch.repairEndedAtMs,
      finalSample: launch.rss.finalSample,
      samples: launch.rss.samples,
    },
    notMeasured: [
      'managed-delegation actor start',
      'typing during startup repair',
    ],
    // The fixture copy warms the OS page cache. The app's roots cache is cold.
    caveats: {
      osPageCache:
        'warm: the fixture copy leaves the record files in the page cache',
      appRootsCache: 'cold at scope open: nothing reads the scope roots before',
    },
  };
}
