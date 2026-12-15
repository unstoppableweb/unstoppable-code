import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from '@playwright/test';
import { signInRealCloudAccount } from './cloud-sign-in.mjs';
import { PERFORMANCE_MOCK_BASE_URL } from './mock-server.mjs';

/*
 * Turn cards with sharing on (CAN-8249).
 *
 * Opt-in. Every changed file and file chip a turn card shows looks up its
 * own share state once it comes near the viewport (CAN-8230, CAN-8241): the
 * renderer resolves the file's share source, then asks main
 * `shared-artifacts:find-by-source`, which reads the source index and, for a
 * file already shared, the hosted artifact. The chat scenarios run signed
 * out, where none of that happens; this one signs a real account in with
 * shared artifacts on.
 *
 * The fixture is one chat in the demo worktree whose turns each changed
 * CHANGED_FILES_PER_TURN files (four of them HTML or Markdown, so shareable)
 * and wrote CHIPS_PER_TURN HTML or Markdown files the diff does not list, so
 * every turn card holds SHAREABLE_PER_TURN shareable files. At the baseline
 * profile's 40 turns that is 320 sources, past the 256 each of the renderer's
 * share state and remembered source caches keeps, so their pruning runs.
 * Forty turns of short replies stay under the transcript's virtualization
 * threshold (80 turns or 128 KiB of text), so every card stays mounted and
 * only the viewport gate decides when a file looks itself up. One turn in
 * SHARED_TURN_EVERY has its first changed HTML file and first chip shared
 * before the measured window, so those lookups also read the hosted
 * artifact.
 *
 * The measured window expands the cards one per painted frame without
 * scrolling, wheel-scrolls the transcript from the bottom to the top and back
 * at a fixed step and cadence, and waits for the lookups to finish after each pass. It then times
 * direct `findBySource` round trips, shared and not, on both builds. A
 * build without the lookups (before CAN-8230) runs the same journey and
 * makes none, so an interleaved pair against it measures their whole cost:
 * the harness's frames, long tasks, main heartbeat and memory, plus the
 * lookups main served and how long each took there.
 *
 * Seeding goes through the on-disk workspace and chat storage both sides of
 * a comparison read, not through either build's own API.
 */

export const TURN_CARDS_SHARING_SCENARIO = 'turn-cards-sharing';

const CHAT_ID = 'turn-cards-sharing-chat';
const CHAT_TITLE = 'Shared turn cards';
const FILES_DIR = 'perf-share';
const CHANGED_FILES = Object.freeze([
  { name: 'report.html', shareable: true },
  { name: 'notes.md', shareable: true },
  { name: 'summary.html', shareable: true },
  { name: 'plan.md', shareable: true },
  { name: 'index.ts', shareable: false },
  { name: 'helpers.ts', shareable: false },
]);
const CHIP_FILES = Object.freeze([
  'out/dashboard.html',
  'out/chart.html',
  'out/handoff.md',
  'out/readme.md',
]);
const CHANGED_FILES_PER_TURN = CHANGED_FILES.length;
const CHIPS_PER_TURN = CHIP_FILES.length;
const SHAREABLE_PER_TURN =
  CHANGED_FILES.filter((file) => file.shareable).length + CHIPS_PER_TURN;
const SHARED_TURN_EVERY = 8;
const MANUAL_API_KEY = 'csk_turn_cards_sharing_perf';
const FIND_BY_SOURCE_CHANNEL = 'shared-artifacts:find-by-source';
const STATS_GLOBAL = '__perfTurnCardsFindBySource';
const SCROLLER = '[data-testid="chat-message-list-scroll"]';
const SCROLL_MARK = 'data-perf-turn-cards-scroller';
const SCROLL_STEP_PX = 240;
const SCROLL_INTERVAL_MS = 16;
const SCROLL_MAX_STEPS = 2_000;
const SETTLE_QUIET_MS = 750;
const SETTLE_TIMEOUT_MS = 60_000;
const PUBLISH_TIMEOUT_MS = 60_000;
const PROBE_CALLS = 8;

function positiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(`${name} must be a positive integer, got ${value}`);
  return value;
}

function turnLabel(turn) {
  return String(turn + 1).padStart(3, '0');
}

function changedPath(turn, name) {
  return `${FILES_DIR}/turn-${turnLabel(turn)}/${name}`;
}

/** About 2 KiB of the file's own type, so a shared one publishes real bytes. */
function fileContent(relativePath, turn) {
  const lines = Array.from(
    { length: 24 },
    (_, line) =>
      `Turn ${turn + 1}, line ${line + 1}: the fixture's measured content for ${relativePath}.`,
  );
  if (relativePath.endsWith('.html'))
    return `<!doctype html><html><head><meta charset="utf-8"><title>Turn ${turn + 1} ${path.basename(relativePath)}</title></head><body><h1>Turn ${turn + 1}</h1>${lines.map((line) => `<p>${line}</p>`).join('')}</body></html>`;
  if (relativePath.endsWith('.md'))
    return `# Turn ${turn + 1}\n\n${lines.map((line) => `- ${line}`).join('\n')}\n`;
  return `${lines.map((line) => `// ${line}`).join('\n')}\nexport const turn = ${turn + 1};\n`;
}

/** One turn: the prompt, the chip writes and a short reply. */
function turnMessages(turn, worktreePath) {
  const prefix = `turn-cards-${turnLabel(turn)}`;
  const timestamp = Date.parse('2026-11-01T12:00:00Z') + turn * 600_000;
  let order = 0;
  const message = (suffix, role, blocks) => ({
    id: `${prefix}-${suffix}`,
    role,
    timestamp: timestamp + (order += 1) * 1_000,
    blocks,
  });
  const messages = [
    message('prompt', 'user', [
      {
        type: 'text',
        text: `Turn ${turn + 1}: update the report pages and write the handoff files.`,
      },
    ]),
    message('timer', 'system', [
      {
        type: 'turn_timer',
        startedAt: timestamp,
        completedAt: timestamp + 120_000,
      },
    ]),
    message('intro', 'assistant', [
      {
        type: 'text',
        text: `Updating turn ${turn + 1}'s pages, then writing its handoff files.`,
      },
    ]),
  ];
  CHIP_FILES.forEach((name, index) => {
    const filePath = path.join(worktreePath, changedPath(turn, name));
    const toolUseId = `${prefix}-write-${index}`;
    messages.push(
      message(`write-${index}`, 'system', [
        {
          type: 'tool_use',
          toolUseId,
          toolName: 'Write',
          input: JSON.stringify({
            file_path: filePath,
            content: fileContent(name, turn),
          }),
        },
        {
          type: 'tool_result',
          toolUseId,
          toolName: 'Write',
          output: `File created successfully at: ${filePath}`,
          isError: false,
        },
      ]),
    );
  });
  messages.push(
    message('final', 'assistant', [
      {
        type: 'text',
        text: `## Turn ${turn + 1} done\n\nI updated ${CHANGED_FILES_PER_TURN} files and wrote ${CHIPS_PER_TURN} handoff files. The report pages render, the notes match them, and the handoff lists what to check next. ${'Each page was checked against its source. '.repeat(16)}`,
      },
    ]),
  );
  return messages;
}

function turnDiff(turn, capturedAt) {
  const files = CHANGED_FILES.map((file, index) => ({
    path: changedPath(turn, file.name),
    status: index % 3 === 0 ? 'added' : 'modified',
    insertions: 12 + index,
    deletions: index % 3 === 0 ? 0 : 4,
  }));
  return {
    files,
    totalInsertions: files.reduce((sum, file) => sum + file.insertions, 0),
    totalDeletions: files.reduce((sum, file) => sum + file.deletions, 0),
    capturedAt,
  };
}

export async function prepareTurnCardsSharing(
  userDataDir,
  config,
  {
    releaseLike = false,
    seedWorkspace,
    workspaceId,
    worktreeId,
    worktreeStorageKey,
  } = {},
) {
  const turns = positiveInteger(
    config.turnCardsSharingTurns,
    'turnCardsSharingTurns',
  );
  const seed = seedWorkspace(userDataDir);
  const worktreePath = seed.workspaces.find(
    (workspace) => workspace.id === workspaceId,
  )?.worktreePath;
  if (!worktreePath) throw new Error('Turn cards fixture has no worktree');

  const messages = [];
  const turnDiffs = {};
  const shared = [];
  for (let turn = 0; turn < turns; turn += 1) {
    for (const name of [
      ...CHANGED_FILES.map((file) => file.name),
      ...CHIP_FILES,
    ]) {
      const relativePath = changedPath(turn, name);
      const absolutePath = path.join(worktreePath, relativePath);
      mkdirSync(path.dirname(absolutePath), { recursive: true });
      writeFileSync(absolutePath, fileContent(name, turn));
    }
    const turnRows = turnMessages(turn, worktreePath);
    messages.push(...turnRows);
    turnDiffs[turnRows[0].id] = turnDiff(
      turn,
      turnRows[turnRows.length - 1].timestamp,
    );
    if (turn % SHARED_TURN_EVERY === 0)
      shared.push(
        changedPath(turn, CHANGED_FILES[0].name),
        changedPath(turn, CHIP_FILES[0]),
      );
  }

  const createdAt = '2026-11-01T12:00:00.000Z';
  const workspaceRoot = path.join(userDataDir, 'workspaces', workspaceId);
  const { require: tsRequire } = await import('tsx/cjs/api');
  const { ChatStorageV2 } = tsRequire(
    '../../src/main/lib/chat-storage-v2.ts',
    import.meta.url,
  );
  const { releaseChatScopeWriterLock } = tsRequire(
    '../../../../packages/core-runtime/src/node/chat/storage/chat-delta-journal/writer-lock.ts',
    import.meta.url,
  );
  // Chat storage sits under the worktree's storage key, not its UUID.
  const storage = new ChatStorageV2(workspaceRoot, worktreeStorageKey);
  await storage.migrate(async () => ({
    revision: 1,
    index: { activeTabId: CHAT_ID, runtimeByChatId: {} },
    recovery: {
      receipts: [],
      mutationIds: [],
      removedTabIds: [],
      removedArchiveEntryIds: [],
      removedMessageIds: [],
    },
    chats: (async function* () {
      yield {
        metadata: {
          id: CHAT_ID,
          title: CHAT_TITLE,
          createdAt,
          kind: 'chat',
          providerType: 'claude',
          turnDiffs,
        },
        messages: (async function* () {
          yield* messages;
        })(),
      };
    })(),
  }));
  const indexes = await storage.indexes();
  const tab = indexes.live.tabs.find((entry) => entry.id === CHAT_ID);
  if (Object.keys(tab?.turnDiffs ?? {}).length !== turns)
    throw new Error('Turn cards fixture did not keep its turn diffs');
  // The seed takes the scope's cross-process writer lock, which this harness
  // process would hold until it exits; hand it back so main can write the
  // scope after launch.
  await releaseChatScopeWriterLock(storage.directory);

  const reset = await fetch(
    `${PERFORMANCE_MOCK_BASE_URL}/__mock/shared-artifacts/reset`,
    { method: 'POST' },
  );
  if (!reset.ok)
    throw new Error(`Shared artifact mock reset answered ${reset.status}`);
  return {
    releaseLike,
    workspaceId,
    worktreeId,
    worktreeStorageKey,
    // The worktree id share sources name: the UUID, or the storage key on a
    // build from before CAN-8003 (see `publishSharedFiles`).
    sourceWorktreeId: worktreeId,
    turns,
    changedFiles: turns * CHANGED_FILES_PER_TURN,
    chips: turns * CHIPS_PER_TURN,
    shareableSources: turns * SHAREABLE_PER_TURN,
    sharedPaths: shared,
    finalText: `Turn ${turns} done`,
  };
}

function sourceFor(fixture, relativePath) {
  return {
    type: 'workspaceFile',
    projectId: fixture.workspaceId,
    worktreeId: fixture.sourceWorktreeId,
    fileRootLocalId: fixture.workspaceId,
    relativePath,
  };
}

async function mockCounters(apiKey) {
  const response = await fetch(
    `${PERFORMANCE_MOCK_BASE_URL}/__mock/shared-artifacts/state?key=${encodeURIComponent(apiKey)}`,
  );
  if (!response.ok)
    throw new Error(`Shared artifact mock state answered ${response.status}`);
  return (await response.json()).counters;
}

/**
 * Shares the fixture's shared files. Main may still be applying the new
 * account when the first call arrives, so an unavailable answer retries.
 * A build from before CAN-8003 names worktrees by storage key, not UUID, so
 * it can't find the UUID's worktree: the sources then name the storage key,
 * here and in the direct round trips, and the pair against such a baseline
 * (CAN-8327) runs the same journey.
 */
async function publishSharedFiles(page, fixture) {
  const deadline = Date.now() + PUBLISH_TIMEOUT_MS;
  for (const relativePath of fixture.sharedPaths) {
    for (;;) {
      const result = await page.evaluate(
        async ({ source, title, idempotencyKey }) => {
          const answer = await window.api.sharedArtifacts.create({
            source,
            title,
            audience: { scope: 'private' },
            idempotencyKey,
          });
          return answer.ok
            ? { ok: true }
            : { ok: false, kind: answer.kind, code: answer.code ?? null };
        },
        {
          source: sourceFor(fixture, relativePath),
          title: path.basename(relativePath),
          idempotencyKey: `turn-cards-${relativePath}`,
        },
      );
      if (result.ok) break;
      if (
        result.kind === 'not_found' &&
        fixture.worktreeStorageKey !== undefined &&
        fixture.sourceWorktreeId !== fixture.worktreeStorageKey
      ) {
        fixture.sourceWorktreeId = fixture.worktreeStorageKey;
        continue;
      }
      if (
        Date.now() > deadline ||
        !String(result.kind).includes('capability_unavailable')
      )
        throw new Error(
          `${TURN_CARDS_SHARING_SCENARIO}: sharing ${relativePath} failed: ${result.kind}${result.code ? ` ${result.code}` : ''}`,
        );
      await delay(500);
    }
  }
}

/**
 * Counts and times every `findBySource` main serves, on its own handler, so
 * a production bundle reports them too: calls, failures, the most in flight
 * at once, and each call's time in main.
 */
async function countFindBySource(electronApp) {
  const wrapped = await electronApp.evaluate(
    ({ ipcMain }, { channel, key }) => {
      const handlers = ipcMain._invokeHandlers;
      const original = handlers?.get(channel);
      if (!handlers || !original) return false;
      const state = {
        calls: 0,
        failures: 0,
        inFlight: 0,
        maxInFlight: 0,
        durationsMs: [],
        lastActivity: Date.now(),
      };
      globalThis[key] = state;
      handlers.set(channel, async (...args) => {
        const startedAt = performance.now();
        state.calls += 1;
        state.inFlight += 1;
        state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
        state.lastActivity = Date.now();
        try {
          return await original(...args);
        } catch (error) {
          state.failures += 1;
          throw error;
        } finally {
          state.inFlight -= 1;
          state.durationsMs.push(performance.now() - startedAt);
          state.lastActivity = Date.now();
        }
      });
      return true;
    },
    { channel: FIND_BY_SOURCE_CHANNEL, key: STATS_GLOBAL },
  );
  if (!wrapped)
    throw new Error(
      `${TURN_CARDS_SHARING_SCENARIO} found no ${FIND_BY_SOURCE_CHANNEL} handler`,
    );
}

function findBySourceState(electronApp) {
  return electronApp.evaluate(
    (_electron, key) => ({
      ...globalThis[key],
      durationsMs: [...(globalThis[key]?.durationsMs ?? [])],
      now: Date.now(),
    }),
    STATS_GLOBAL,
  );
}

/** The chips, share states and changed-file rows the transcript shows. */
function cardCounts(page) {
  return page.evaluate(() => ({
    cards: document.querySelectorAll('[data-testid="turn-files"]').length,
    collapsed: document.querySelectorAll(
      '[data-testid="turn-files"] button[aria-label="Expand changed files"]',
    ).length,
    chips: document.querySelectorAll('[data-testid="turn-file-chip"]').length,
    chipShareStates: document.querySelectorAll(
      '[data-testid="turn-file-chip-share-state"]',
    ).length,
    rowShareStates: document.querySelectorAll(
      '[data-testid="turn-changed-file-share-state"]',
    ).length,
    shareButtons: document.querySelectorAll(
      '[data-testid="turn-files"] button[aria-label^="Share "]',
    ).length,
  }));
}

/**
 * No lookup in flight or started for SETTLE_QUIET_MS, and the cards'
 * counts unchanged as long. Returns how long that took, quiet time included.
 */
async function waitUntilSettled(page, electronApp, label) {
  const startedAt = Date.now();
  let last = '';
  let lastChange = Date.now();
  for (;;) {
    const counts = JSON.stringify(await cardCounts(page));
    if (counts !== last) {
      last = counts;
      lastChange = Date.now();
    }
    const lookups = await findBySourceState(electronApp);
    if (
      lookups.inFlight === 0 &&
      lookups.now - lookups.lastActivity >= SETTLE_QUIET_MS &&
      Date.now() - lastChange >= SETTLE_QUIET_MS
    )
      return Date.now() - startedAt;
    if (Date.now() - startedAt > SETTLE_TIMEOUT_MS)
      throw new Error(
        `${TURN_CARDS_SHARING_SCENARIO}: ${label} did not settle: ${String(lookups.inFlight)} lookups in flight, cards ${last}`,
      );
    await delay(50);
  }
}

/**
 * Marks the transcript scroller and finds a point over it but outside every
 * turn card, so the fixed pointer never hovers a changed-file row into its
 * diff preview while the transcript moves under it.
 */
async function scrollTarget(page) {
  const target = await page.evaluate(
    ({ selector, mark }) => {
      const scroller = [...document.querySelectorAll(selector)].at(-1);
      if (!scroller) return { error: 'no transcript scroller' };
      scroller.setAttribute(mark, '');
      const rect = scroller.getBoundingClientRect();
      for (let x = rect.left + 2; x < rect.left + rect.width / 2; x += 8) {
        for (const y of [rect.top + rect.height / 2, rect.top + 40]) {
          const hit = document.elementFromPoint(x, y);
          if (
            hit &&
            scroller.contains(hit) &&
            !hit.closest('[data-testid="turn-files"]') &&
            !hit.closest('button, a, [role="button"]')
          )
            return {
              x: Math.round(x),
              y: Math.round(y),
            };
        }
      }
      return {
        error: `no point beside the cards in ${JSON.stringify(rect.toJSON())}`,
      };
    },
    { selector: SCROLLER, mark: SCROLL_MARK },
  );
  if ('error' in target)
    throw new Error(`${TURN_CARDS_SHARING_SCENARIO}: ${target.error}`);
  return target;
}

function scrollPosition(page) {
  return page.evaluate((mark) => {
    const scroller = document.querySelector(`[${mark}]`);
    return scroller
      ? {
          top: scroller.scrollTop,
          maxTop: scroller.scrollHeight - scroller.clientHeight,
        }
      : null;
  }, SCROLL_MARK);
}

/** Wheel-scrolls to the transcript's top or end; returns the steps taken. */
async function wheelToEnd(page, direction) {
  const startedAt = performance.now();
  for (let steps = 0; steps < SCROLL_MAX_STEPS; steps += 1) {
    await page.mouse.wheel(0, direction * SCROLL_STEP_PX);
    const wait =
      startedAt + (steps + 1) * SCROLL_INTERVAL_MS - performance.now();
    if (wait > 0) await delay(wait);
    const position = await scrollPosition(page);
    // A missing scroller is a failed pass, never an end reached.
    if (position === null)
      throw new Error(
        `${TURN_CARDS_SHARING_SCENARIO}: the transcript scroller went away mid-scroll`,
      );
    if (
      (direction > 0 && position.top >= position.maxTop - 1) ||
      (direction < 0 && position.top <= 0)
    )
      return steps + 1;
  }
  throw new Error(
    `${TURN_CARDS_SHARING_SCENARIO}: the scroll did not reach its ${direction > 0 ? 'end' : 'top'} in ${SCROLL_MAX_STEPS} steps`,
  );
}

/** Runs in the renderer: `count` direct lookups of `source`, timed. */
async function probeFindBySource({ source, count }) {
  const durations = [];
  for (let call = 0; call < count; call += 1) {
    const startedAt = performance.now();
    const result = await window.api.sharedArtifacts.findBySource(source);
    durations.push(performance.now() - startedAt);
    if (!result.ok)
      return { error: `${result.kind}${result.code ? ` ${result.code}` : ''}` };
  }
  return { durations };
}

function percentile(values, fraction) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[
    Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))
  ];
}

/**
 * Definitions with the harness helpers injected, so this file never imports
 * `scenarios.mjs`, which imports it.
 */
export function turnCardsSharingScenarios({
  recordTask,
  recordFrameWindow,
  openMainPage,
  seedWorkspace,
  workspaceId,
  worktreeId,
  worktreeStorageKey,
  worktreeBranch,
}) {
  return {
    [TURN_CARDS_SHARING_SCENARIO]: {
      prepare: (userDataDir, config, options) =>
        prepareTurnCardsSharing(userDataDir, config, {
          ...options,
          seedWorkspace,
          workspaceId,
          worktreeId,
          worktreeStorageKey,
        }),
      // Not timed: a real account signed in (a production bundle comes up as
      // a guest, which gets no Share controls), the shared files published,
      // the chat open at its last turn with every card collapsed, and main's
      // lookups counted from here on.
      beforeCapture: async ({ page, app, electronApp, fixture }) => {
        await app.waitForShell({ timeout: 60_000 });
        fixture.apiKey = await signInRealCloudAccount(page, electronApp, {
          scenario: TURN_CARDS_SHARING_SCENARIO,
          manualKey: MANUAL_API_KEY,
        });
        await publishSharedFiles(page, fixture);
        await openMainPage(page);
        await app.selectWorktree(worktreeBranch);
        const tab = page.getByTestId(`panel-tab-panel-chat-${CHAT_ID}`);
        await tab.click();
        await expect(tab).toHaveAttribute('aria-selected', 'true');
        await expect(page.getByText(fixture.finalText).first()).toBeVisible({
          timeout: 60_000,
        });
        await countFindBySource(electronApp);
        fixture.settleBeforeMs = await waitUntilSettled(
          page,
          electronApp,
          'the open chat',
        );
        fixture.mockBefore = await mockCounters(fixture.apiKey);
      },
      run: async ({ page, electronApp, tasks, fixture }) => {
        const settle = {};
        await recordTask(tasks, 'turn_cards_expand', async () => {
          // One card per painted frame, as a person expands them, not one
          // commit that mounts every card's files at once.
          const expanded = await page.evaluate(async () => {
            const toggles = document.querySelectorAll(
              '[data-testid="turn-files"] button[aria-label="Expand changed files"]',
            );
            const nextFrame = () =>
              new Promise((resolve) => {
                requestAnimationFrame(() => requestAnimationFrame(resolve));
              });
            for (const toggle of toggles) {
              toggle.click();
              await nextFrame();
            }
            return toggles.length;
          });
          if (expanded !== fixture.turns)
            throw new Error(
              `${TURN_CARDS_SHARING_SCENARIO}: expanded ${String(expanded)} of ${String(fixture.turns)} turn cards`,
            );
          await expect(page.getByTestId('turn-file-chip')).toHaveCount(
            fixture.chips,
            { timeout: 30_000 },
          );
        });
        settle.afterExpandMs = await waitUntilSettled(
          page,
          electronApp,
          'the expanded cards',
        );
        const target = await scrollTarget(page);
        await page.mouse.move(target.x, target.y);
        const upSteps = await recordFrameWindow(
          tasks,
          'scroll',
          'turn-cards-up',
          () =>
            recordTask(tasks, 'turn_cards_scroll_up', () =>
              wheelToEnd(page, -1),
            ),
        );
        settle.afterUpMs = await waitUntilSettled(
          page,
          electronApp,
          'the scroll to the top',
        );
        const afterUp = await cardCounts(page);
        const downSteps = await recordFrameWindow(
          tasks,
          'scroll',
          'turn-cards-down',
          () =>
            recordTask(tasks, 'turn_cards_scroll_down', () =>
              wheelToEnd(page, 1),
            ),
        );
        settle.afterDownMs = await waitUntilSettled(
          page,
          electronApp,
          'the scroll to the end',
        );
        const afterDown = await cardCounts(page);
        const lookups = await findBySourceState(electronApp);
        const mockAfter = await mockCounters(fixture.apiKey);

        // Direct round trips, the same on a build whose cards look nothing
        // up: one shared source and one that is not, each PROBE_CALLS times.
        const probes = {};
        for (const [kind, relativePath] of [
          ['shared', fixture.sharedPaths[0]],
          ['unshared', changedPath(0, CHANGED_FILES[1].name)],
        ]) {
          const probe = await page.evaluate(probeFindBySource, {
            source: sourceFor(fixture, relativePath),
            count: PROBE_CALLS,
          });
          if ('error' in probe)
            throw new Error(
              `${TURN_CARDS_SHARING_SCENARIO}: findBySource for a ${kind} file failed: ${probe.error}`,
            );
          probes[kind] = probe.durations;
          for (const durationMs of probe.durations)
            tasks.push({
              kind: `turn_cards_find_by_source_${kind}`,
              status: 'ok',
              durationMs,
            });
        }

        return {
          turnCardsSharing: {
            turns: fixture.turns,
            changedFiles: fixture.changedFiles,
            chips: fixture.chips,
            shareableSources: fixture.shareableSources,
            sharedFiles: fixture.sharedPaths.length,
            scrollSteps: { up: upSteps, down: downSteps },
            settleMs: { beforeCapture: fixture.settleBeforeMs, ...settle },
            cardsAfterUp: afterUp,
            cardsAfterDown: afterDown,
            // The cards' own lookups: every call main served from the open
            // chat to the end of the second pass, before the direct probes.
            findBySource: {
              calls: lookups.calls,
              failures: lookups.failures,
              maxInFlight: lookups.maxInFlight,
              mainMsTotal: lookups.durationsMs.reduce(
                (sum, value) => sum + value,
                0,
              ),
              mainMsP50: percentile(lookups.durationsMs, 0.5),
              mainMsP95: percentile(lookups.durationsMs, 0.95),
              mainMsMax:
                lookups.durationsMs.length === 0
                  ? null
                  : Math.max(...lookups.durationsMs),
            },
            hostedGets: mockAfter.gets - fixture.mockBefore.gets,
            probeMs: probes,
          },
        };
      },
    },
  };
}
