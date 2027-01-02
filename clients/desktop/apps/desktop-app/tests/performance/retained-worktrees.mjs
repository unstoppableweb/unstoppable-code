import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { roundMetric } from './statistics.mjs';

const RETAINED_COWORK_ENTRIES = 4;

export function retainedWorktreesIdleConfig(config) {
  if (config.retainedWorktrees + 1 + RETAINED_COWORK_ENTRIES > 175)
    throw new Error(
      `retained-worktrees-idle supports at most ${174 - RETAINED_COWORK_ENTRIES} worktrees`,
    );
  return {
    ...config,
    powerUserWorktrees: config.retainedWorktrees,
    powerUserWorkspaces: 4,
    powerUserRepositories: 3,
    powerUserCoworkWorkspaces: 1,
    powerUserCoworkEntries: RETAINED_COWORK_ENTRIES,
    powerUserChatTabs: Math.min(175, config.retainedWorktrees + 20),
    powerUserMessages: 2_000,
    powerUserSourceFilesPerRepo: 40,
    powerUserPipelineExecutions: 10,
    powerUserPipelineTotalBytes: 1_000_000,
  };
}

const ACTIVE_WATCHER_CREATED_AT = '2026-07-02T12:00:00.000Z';
const ACTIVE_WATCHER_ID_PREFIX = 'perf-active-chat-watcher-';

function retainedSetupAuthority({ id, type, name }) {
  const owner = { kind: 'personal' };
  return {
    sourceOwner: owner,
    resourceIncarnation: JSON.stringify({
      projectId: id,
      owner,
      readiness: 'ready',
      name,
      type,
    }),
  };
}

export function seedRetainedActiveChatWatchers(
  userDataDir,
  count,
  { excludeBranch },
) {
  const workspacesRoot = path.join(userDataDir, 'workspaces');
  const index = JSON.parse(
    readFileSync(path.join(workspacesRoot, 'index.json'), 'utf8'),
  );
  const setupAuthorities = new Map();
  const projects = index.workspaces.flatMap(({ id, type, name }) => {
    const listPath = path.join(workspacesRoot, id, 'worktrees.json');
    if (type === 'cowork' || !existsSync(listPath)) return [];
    setupAuthorities.set(id, retainedSetupAuthority({ id, type, name }));
    const rows = JSON.parse(readFileSync(listPath, 'utf8')).worktrees ?? [];
    const chats = rows.slice(0, -1).flatMap((row) => {
      const chatsPath = path.join(
        workspacesRoot,
        id,
        'chats',
        `${row.id}.json`,
      );
      if (
        row.hidden === true ||
        row.branchName === excludeBranch ||
        !existsSync(chatsPath)
      )
        return [];
      const chatId = JSON.parse(readFileSync(chatsPath, 'utf8')).tabs?.[0]?.id;
      return chatId ? [{ projectId: id, taskId: row.id, chatId }] : [];
    });
    return chats.length >= 2 ? [chats] : [];
  });
  const targets = [];
  for (let depth = 0; targets.length < count; depth += 1) {
    const layer = projects.filter((chats) => depth < chats.length);
    if (layer.length === 0)
      throw new Error(
        `--retained-active-watchers supports at most ${targets.length} watchers at this worktree count`,
      );
    for (const chats of layer) {
      if (targets.length === count) break;
      targets.push({
        target: chats[depth],
        destination: chats[(depth + 1) % chats.length],
      });
    }
  }
  const legacy = [];
  const canonical = [];
  for (const [ordinal, { target, destination }] of targets.entries()) {
    const current = ordinal % 2 === 1;
    const id = `${ACTIVE_WATCHER_ID_PREFIX}${String(ordinal + 1).padStart(3, '0')}`;
    const row = {
      version: 1,
      id,
      trigger: current
        ? 'project_task_chat_completion'
        : 'worktree_chat_completion',
      status: 'active',
      label: `Retained chat watcher ${ordinal + 1}`,
      target: {
        kind: 'worktree_chat',
        projectId: target.projectId,
        worktreeId: target.taskId,
        chatId: target.chatId,
      },
      destination: {
        projectId: destination.projectId,
        worktreeId: destination.taskId,
        chatId: destination.chatId,
      },
      ...(current
        ? {
            canonical: {
              trigger: 'project_task_chat_completion',
              target: {
                projectId: target.projectId,
                taskId: target.taskId,
                chatId: target.chatId,
              },
            },
            observation: {
              mode: 'current',
              armedAt: ACTIVE_WATCHER_CREATED_AT,
            },
            setupAuthority: setupAuthorities.get(target.projectId),
          }
        : {}),
      createdAt: ACTIVE_WATCHER_CREATED_AT,
      updatedAt: ACTIVE_WATCHER_CREATED_AT,
      dedupeKey: `perf-active-chat-watcher-dedupe-${id}`,
    };
    (current ? canonical : legacy).push(row);
  }
  const legacyPath = path.join(userDataDir, 'app-advisor-watchers.json');
  const legacyFile = existsSync(legacyPath)
    ? JSON.parse(readFileSync(legacyPath, 'utf8'))
    : { version: 1, updatedAt: ACTIVE_WATCHER_CREATED_AT, watchers: [] };
  legacyFile.watchers.push(...legacy);
  writeFileSync(legacyPath, `${JSON.stringify(legacyFile, null, 2)}\n`);
  writeFileSync(
    path.join(userDataDir, 'app-advisor-watchers-canonical.json'),
    `${JSON.stringify({ version: 1, updatedAt: ACTIVE_WATCHER_CREATED_AT, watchers: canonical })}\n`,
  );
  return {
    count: targets.length,
    legacy: legacy.length,
    current: canonical.length,
    projects: new Set(targets.map(({ target }) => target.projectId)).size,
  };
}

export function retainedActiveChatWatchersAfterRun(summaries, seeded) {
  const rows = summaries.filter(({ id }) =>
    id.startsWith(ACTIVE_WATCHER_ID_PREFIX),
  );
  const statuses = {};
  const unavailable = {};
  for (const { status, availability } of rows) {
    statuses[status] = (statuses[status] ?? 0) + 1;
    if (availability)
      unavailable[availability] = (unavailable[availability] ?? 0) + 1;
  }
  const allowedActive = rows.filter(
    ({ status, availability }) => status === 'active' && !availability,
  ).length;
  const afterRun = {
    listed: rows.length,
    allowedActive,
    statuses,
    unavailable,
  };
  if (allowedActive !== seeded.count)
    throw new Error(
      `retained-worktrees-idle: ${allowedActive} of ${seeded.count} seeded chat watchers stayed active and allowed (${JSON.stringify(afterRun)})`,
    );
  return afterRun;
}

export const RETAINED_ROW_BYTES = 3_000;

export const WORKTREE_LIST_WRITE = 'replace.worktrees';

async function readBy(read, deadline, now) {
  const pending = Promise.resolve()
    .then(read)
    .then((value) => ({ value }));
  pending.catch(() => {});
  for (;;) {
    const left = deadline - now();
    if (left <= 0) return { missed: true };
    let timer;
    const settled = await Promise.race([
      pending,
      new Promise((resolve) => {
        timer = setTimeout(resolve, Math.ceil(left));
      }),
    ]).finally(() => clearTimeout(timer));
    if (settled) return settled;
  }
}

export async function waitForQuietListWrites({
  readCount,
  sleep,
  now,
  quietMs,
  intervalMs,
  timeoutMs,
  startedAt = now(),
}) {
  if (!(timeoutMs > quietMs))
    throw new Error('The list-quiet timeout must exceed its quiet period');
  const deadline = startedAt + timeoutMs;
  const result = (fields) => ({
    quietMs,
    timeoutMs,
    waitedMs: Math.round(now() - startedAt),
    ...fields,
  });
  if (now() >= deadline) return result({ measured: true, timedOut: true });
  const first = await readBy(readCount, deadline, now);
  if (first.missed)
    return result({ measured: true, timedOut: true, readPending: true });
  let count = first.value;
  if (count === null) return result({ measured: false, timedOut: false });
  let unchangedSince = now();
  for (;;) {
    const at = now();
    if (at >= deadline)
      return result({ measured: true, timedOut: true, listWrites: count });
    if (at - unchangedSince >= quietMs)
      return result({ measured: true, timedOut: false, listWrites: count });
    await sleep(Math.min(intervalMs, deadline - at));
    if (now() >= deadline) continue;
    const read = await readBy(readCount, deadline, now);
    if (read.missed)
      return result({
        measured: true,
        timedOut: true,
        readPending: true,
        listWrites: count,
      });
    const next = read.value;
    if (next === null) return result({ measured: false, timedOut: false });
    if (next !== count) {
      count = next;
      unchangedSince = now();
    }
  }
}

export const FALLBACK_BASELINE_READ_MS = 10_000;

export async function quietIdleBaseline({
  listQuiet: waited,
  wait,
  readBaseline,
  listWritesOf,
  now,
  startedAt,
  fallbackReadMs = FALLBACK_BASELINE_READ_MS,
}) {
  let listQuiet = waited;
  let restarts = 0;
  const timedOut = (fields = {}) => ({
    ...listQuiet,
    timedOut: true,
    waitedMs: Math.round(now() - startedAt),
    ...fields,
  });
  for (;;) {
    if (listQuiet.readPending) return { listQuiet, restarts };
    const deadline = startedAt + listQuiet.timeoutMs;
    if (listQuiet.measured && !listQuiet.timedOut && now() >= deadline)
      listQuiet = timedOut({ baselineLate: true });
    if (!listQuiet.measured || listQuiet.timedOut) {
      const read = await readBy(readBaseline, now() + fallbackReadMs, now);
      return read.missed
        ? { listQuiet: timedOut({ readPending: true }), restarts }
        : { listQuiet, baseline: read.value, restarts };
    }
    const read = await readBy(readBaseline, deadline, now);
    if (read.missed)
      return { listQuiet: timedOut({ readPending: true }), restarts };
    const baseline = read.value;
    if (now() >= deadline)
      return {
        listQuiet: timedOut({ baselineLate: true }),
        baseline,
        restarts,
      };
    if (listWritesOf(baseline) === listQuiet.listWrites)
      return { listQuiet, baseline, restarts };
    restarts += 1;
    listQuiet = await wait();
  }
}

function storedRowBytes(row) {
  const empty = JSON.stringify({ version: 1, worktrees: [] }, null, 2);
  return (
    Buffer.byteLength(
      JSON.stringify({ version: 1, worktrees: [row] }, null, 2),
    ) - Buffer.byteLength(empty)
  );
}

export function padRetainedWorktreeRow(row, bytes = RETAINED_ROW_BYTES) {
  const keys = [...(row.pausedHookKeys ?? [])];
  const padded = { ...row, pausedHookKeys: keys };
  let ordinal = 0;
  while (storedRowBytes(padded) < bytes) {
    ordinal += 1;
    keys.push(
      `perf-retained-${createHash('sha256').update(`${row.id}:${ordinal}`).digest('hex').slice(0, 32)}`,
    );
  }
  keys.sort();
  return padded;
}

export function counterDeltas(start, end, keep) {
  const deltas = {};
  for (const [key, value] of Object.entries(end ?? {})) {
    if (!keep(key) || typeof value !== 'number') continue;
    const delta = value - (start?.[key] ?? 0);
    if (delta > 0) deltas[key] = delta;
  }
  return deltas;
}

export function scaled(deltas, divisor) {
  return Object.fromEntries(
    Object.entries(deltas)
      .map(([key, value]) => [key, roundMetric(value / divisor)])
      .sort((left, right) => right[1] - left[1]),
  );
}

const countedWork = (key) => !key.endsWith('.us') && !key.endsWith('.bytes');

const RETAINED_EVENT_IPC = [
  'invoke.desktop:session-snapshot',
  'invoke.worktree:recovery-list',
  'invoke.preferences:load',
];

function captureRoundTripMs(start, end) {
  const timed = counterDeltas(
    start,
    end,
    (key) => key === 'port.capture' || key === 'port.capture.us',
  );
  const captures = timed['port.capture'] ?? 0;
  return captures > 0
    ? roundMetric((timed['port.capture.us'] ?? 0) / captures / 1000)
    : null;
}

function isMetadataRead(key) {
  return /^read\.(index|manifest|worktrees)\./.test(key);
}

function sumOf(values, keep) {
  return roundMetric(
    Object.entries(values)
      .filter(([key]) => keep(key))
      .reduce((sum, [, value]) => sum + value, 0),
  );
}

export function retainedIdleRates(start, end, events) {
  const seconds = (end.at - start.at) / 1000;
  const cpuMicros =
    end.cpu.user - start.cpu.user + (end.cpu.system - start.cpu.system);
  const w5 = counterDeltas(start.w5, end.w5, countedWork);
  const ipc = counterDeltas(start.ipc, end.ipc, countedWork);
  const hasMetadata = Boolean(start.metadata && end.metadata);
  const metadata = counterDeltas(start.metadata, end.metadata, countedWork);
  const hasStale = Boolean(start.stale && end.stale);
  const stale = counterDeltas(start.stale, end.stale, countedWork);
  const provider = counterDeltas(start.provider, end.provider, countedWork);
  const hasW5Caller = Boolean(start.w5Caller && end.w5Caller);
  const w5Caller = counterDeltas(start.w5Caller, end.w5Caller, countedWork);
  const w5PerSecond = scaled(w5, seconds);
  const rates = {
    seconds: roundMetric(seconds),
    mainCpuPercentOfCore: roundMetric(
      (cpuMicros / 1000 / (seconds * 1000)) * 100,
    ),
    metadataReadsPerSecond: sumOf(w5PerSecond, isMetadataRead),
    metadataCapturesPerSecond: Math.max(
      w5PerSecond['readView.captured'] ?? 0,
      w5PerSecond['port.capture'] ?? 0,
    ),
    captureRoundTripMs: captureRoundTripMs(start.w5, end.w5),
    configReadsPerSecond: hasMetadata
      ? sumOf(scaled(metadata, seconds), (key) => key.startsWith('config.'))
      : null,
    w5PerSecond,
    metadataPerSecond: hasMetadata ? scaled(metadata, seconds) : null,
    stalePerSecond: hasStale ? scaled(stale, seconds) : null,
    w5CallerPerSecond: hasW5Caller ? scaled(w5Caller, seconds) : null,
    snapshotBuildsPerSecond: hasStale
      ? roundMetric((stale['snapshot.build'] ?? 0) / seconds)
      : null,
    ipcPerSecond: Object.fromEntries(
      Object.entries(scaled(ipc, seconds)).slice(0, 25),
    ),
  };
  if (!events) return rates;
  const signals =
    (events.source === 'provider' ? provider : ipc)[events.key] ?? 0;
  if (signals === 0) return { ...rates, events: { key: events.key, count: 0 } };
  return {
    ...rates,
    events: {
      key: events.key,
      count: signals,
      perEvent: {
        metadataReads: roundMetric(sumOf(w5, isMetadataRead) / signals),
        configReads: hasMetadata
          ? roundMetric(
              sumOf(metadata, (key) => key.startsWith('config.')) / signals,
            )
          : null,
        metadata: hasMetadata ? scaled(metadata, signals) : null,
        snapshotBuilds: hasStale
          ? roundMetric((stale['snapshot.build'] ?? 0) / signals)
          : null,
        stale: hasStale ? scaled(stale, signals) : null,
        w5Caller: hasW5Caller ? scaled(w5Caller, signals) : null,
        ipc: scaled(
          Object.fromEntries(
            RETAINED_EVENT_IPC.map((key) => [key, ipc[key] ?? 0]),
          ),
          signals,
        ),
      },
    },
  };
}

export function retainedPerEventFromRates(rates, count) {
  const events = Math.max(count, 1);
  const total = (perSecond) => perSecond * rates.seconds;
  const totals = (perSecond) =>
    perSecond === null
      ? null
      : scaled(
          Object.fromEntries(
            Object.entries(perSecond).map(([key, rate]) => [key, total(rate)]),
          ),
          events,
        );
  return {
    metadataReads: roundMetric(total(rates.metadataReadsPerSecond) / events),
    configReads:
      rates.configReadsPerSecond === null
        ? null
        : roundMetric(total(rates.configReadsPerSecond) / events),
    metadata: totals(rates.metadataPerSecond),
    snapshotBuilds:
      rates.snapshotBuildsPerSecond === null
        ? null
        : roundMetric(total(rates.snapshotBuildsPerSecond) / events),
    stale: totals(rates.stalePerSecond),
    w5Caller: totals(rates.w5CallerPerSecond ?? null),
  };
}

const isStaleRequest = (key) => key.startsWith('request.');

function addStaleWork(add, prefix, snapshotBuilds, stale) {
  add(`${prefix}snapshotBuilds`, snapshotBuilds);
  if (!stale) return;
  add(`${prefix}stale.broadcast`, stale.broadcast ?? 0);
  add(`${prefix}stale.requests`, sumOf(stale, isStaleRequest));
  for (const [key, value] of Object.entries(stale))
    if (key !== 'snapshot.build') add(`${prefix}stale.${key}`, value);
}

export async function measureRetainedPhases(
  { profile, idle, stale, focus, chat, settle },
  env = process.env,
) {
  const phases = { idle };
  if (profile === 'stress' && env.RETAINED_WORKTREES_MATCHED_GATE === 'true')
    return phases;

  phases.stale = await stale();
  await settle();
  phases.focus = await focus();
  await settle();
  phases.chat = await chat();
  return phases;
}

export function retainedEventWork({ idle, stale, focus, chat }) {
  if (!stale?.events?.perEvent || !focus?.events?.perEvent) return null;
  const work = {};
  const add = (key, value) => {
    if (Number.isFinite(value)) work[key] = value;
  };
  const total = (perSecond) =>
    perSecond === null || perSecond === undefined
      ? null
      : Math.round(perSecond * idle.seconds);
  add('idle.metadataReads', total(idle.metadataReadsPerSecond));
  add('idle.metadataCaptures', total(idle.metadataCapturesPerSecond));
  add('idle.configReads', total(idle.configReadsPerSecond));
  if (idle.w5PerSecond && idle.metadataPerSecond)
    add('idle.listCommits', total(idle.w5PerSecond[WORKTREE_LIST_WRITE] ?? 0));
  addStaleWork(
    add,
    'idle.',
    total(idle.snapshotBuildsPerSecond),
    idle.stalePerSecond
      ? Object.fromEntries(
          Object.entries(idle.stalePerSecond).map(([key, rate]) => [
            key,
            total(rate),
          ]),
        )
      : null,
  );
  for (const [phase, rates] of [
    ['stale', stale],
    ['focus', focus],
  ]) {
    const { perEvent } = rates.events;
    add(`${phase}.perEvent.metadataReads`, perEvent.metadataReads);
    add(`${phase}.perEvent.configReads`, perEvent.configReads);
    for (const [channel, value] of Object.entries(perEvent.ipc ?? {}))
      add(`${phase}.perEvent.ipc.${channel}`, value);
    addStaleWork(
      add,
      `${phase}.perEvent.`,
      perEvent.snapshotBuilds,
      perEvent.stale,
    );
  }
  const focusMetadata = focus.events.perEvent.metadata;
  if (focusMetadata)
    add(
      'focus.perEvent.recoveryListReads',
      focusMetadata['recovery.list'] ?? 0,
    );
  const chatPerEvent = chat?.events?.perEvent;
  if (chatPerEvent) {
    add('chat.perEvent.metadataReads', chatPerEvent.metadataReads);
    add('chat.perEvent.configReads', chatPerEvent.configReads);
    addStaleWork(
      add,
      'chat.perEvent.',
      chatPerEvent.snapshotBuilds,
      chatPerEvent.stale,
    );
  }
  return work;
}
