import { createHash } from 'node:crypto';
import {
  constants as fsConstants,
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { require as tsRequire } from 'tsx/cjs/api';
import { validateDelegationHistoryTemplateCache } from './delegation-history-template-cache.mjs';

const CHAT_STORAGE_MODULES = '../../../../packages/core-runtime/src/node/chat';
const { startupRepairCheckpointPath } = tsRequire(
  '../../src/main/lib/startup-repair-checkpoint-path.ts',
  import.meta.url,
);
const { delegationBlockId, delegationTranscriptMessages } = tsRequire(
  '../../../../packages/agent-transcript/src/lib/delegation-transcript.ts',
  import.meta.url,
);

let storageLayout;

function worktreeStorageLayout() {
  return (storageLayout ??= tsRequire(
    '../../../../packages/core-runtime/src/node/worktree/storage-layout.ts',
    import.meta.url,
  ));
}

function delegationHistoryStoreRoots(dataRoot, workspaceId) {
  return worktreeStorageLayout().resolveWorktreeStoreRoots({
    dataRoot,
    workspaceId,
    chatRootKind: 'workspace',
  });
}

export function delegationHistoryStorePath(root, projectId, worktreeId, store) {
  const { worktreeStorePath } = worktreeStorageLayout();
  return worktreeStorePath(
    store,
    delegationHistoryStoreRoots(root, projectId),
    worktreeId,
  );
}

function loadFormat4Writers() {
  const load = (file) =>
    tsRequire(`${CHAT_STORAGE_MODULES}/${file}`, import.meta.url);
  return {
    ...tsRequire('../../src/main/lib/chat-storage-v2.ts', import.meta.url),
    ...tsRequire(
      '../../src/main/services/chat-state-v2-backend.ts',
      import.meta.url,
    ),
    ...load('storage/chat-transcript-log.ts'),
    ...load('storage/chat-delta-journal/format.ts'),
    DELTA_INDEX_FILE_NAMES: load('storage/chat-delta-journal/replay.ts')
      .DELTA_INDEX_FILE_NAMES,
    ...load('storage/chat-delta-journal/stream-registry-read.ts'),
    ...load('storage/chat-delta-journal/writer-lock.ts'),
    ...load('delegation/record-v3.ts'),
  };
}

// 5 adds canonical anchors and task text for the format-4 parent cards.
export const DELEGATION_HEAVY_HISTORY_GENERATOR_VERSION = 5;

const MIB = 1024 * 1024;
const KIB = 1024;

export const DELEGATION_HEAVY_HISTORY_DEFAULTS = Object.freeze({
  seed: 'can-7166',
  // 17 scopes, 1,024 MiB in total; the largest mirrors the reported 491 MiB.
  scopeSizesMiB: Object.freeze([
    500, 96, 80, 64, 56, 48, 40, 32, 28, 24, 20, 12, 8, 6, 4, 4, 2,
  ]),
  v1Share: 0.02,
  v3Share: 0.04,
  chatsPerScope: 24,
});

// Record bodies: about 84% small, 15% medium, 1% large, a mean near
// 260 KiB, so the 500 MiB scope holds about 2,000 records (CAN-7166 plan 3.2).
const SIZE_CLASSES = Object.freeze([
  { share: 0.84, min: 8 * KIB, max: 64 * KIB },
  { share: 0.15, min: 128 * KIB, max: 1 * MIB },
  { share: 0.01, min: 4 * MIB, max: 24 * MIB },
]);
// Stays under DELEGATION_STORAGE_RECORD_MAX_BYTES (32 MiB) with its envelope.
const MAX_RECORD_BYTES = 24 * MIB + 64 * KIB;
const MIN_RECORD_BYTES = 8 * KIB;
const TRANSCRIPT_ITEM_TEXT_BYTES = 4 * KIB;
const FIXTURE_EPOCH_MS = 1_760_000_000_000;
const CORPUS_BYTES = MIB;

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function seedNumber(...parts) {
  return createHash('sha256')
    .update(parts.join('\u0000'))
    .digest()
    .readUInt32BE(0);
}

function hex(...parts) {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex');
}

function uuid(...parts) {
  const digest = hex(...parts);
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `4${digest.slice(13, 16)}`,
    `8${digest.slice(17, 20)}`,
    digest.slice(20, 32),
  ].join('-');
}

const WORDS = Object.freeze(
  'the delegate read file src index test result error handler update review change patch branch commit worker scope record stream output token model plan step check build value list item table query'.split(
    ' ',
  ),
);

function textCorpus(seed) {
  const random = mulberry32(seedNumber(seed, 'corpus'));
  const words = [];
  let bytes = 0;
  while (bytes < CORPUS_BYTES) {
    const word = WORDS[Math.floor(random() * WORDS.length)];
    words.push(word);
    bytes += word.length + 1;
  }
  return words.join(' ').slice(0, CORPUS_BYTES);
}

/** Size and distribution overrides are for local generator checks. */
export function delegationHeavyHistoryOptions(overrides = {}) {
  const defaults = DELEGATION_HEAVY_HISTORY_DEFAULTS;
  const options = {
    seed: overrides.seed ?? defaults.seed,
    scopeSizesMiB: [...(overrides.scopeSizesMiB ?? defaults.scopeSizesMiB)],
    v1Share: overrides.v1Share ?? defaults.v1Share,
    v3Share: overrides.v3Share ?? defaults.v3Share,
    chatsPerScope: overrides.chatsPerScope ?? defaults.chatsPerScope,
  };
  if (
    !Array.isArray(options.scopeSizesMiB) ||
    options.scopeSizesMiB.length < 1 ||
    !options.scopeSizesMiB.every(
      (size) => Number.isFinite(size) && size > 0 && size <= 4096,
    )
  )
    throw new Error('Delegation history scope sizes must be positive MiB');
  for (const share of [options.v1Share, options.v3Share])
    if (!Number.isFinite(share) || share < 0 || share > 1)
      throw new Error('Delegation history version shares must be in [0, 1]');
  if (options.v1Share + options.v3Share > 1)
    throw new Error('Delegation history version shares exceed 1');
  if (!Number.isInteger(options.chatsPerScope) || options.chatsPerScope < 1)
    throw new Error('Delegation history chats per scope must be positive');
  return options;
}

export function planDelegationHeavyHistory(options, scopes) {
  if (scopes.length !== options.scopeSizesMiB.length)
    throw new Error('Delegation history needs one target scope per size');
  return scopes.map((scope, scopeIndex) => {
    const random = mulberry32(seedNumber(options.seed, 'scope', scopeIndex));
    const targetBytes = Math.round(options.scopeSizesMiB[scopeIndex] * MIB);
    const records = [];
    let plannedBytes = 0;
    while (plannedBytes < targetBytes) {
      const pick = random();
      let cumulative = 0;
      let sizeClass = SIZE_CLASSES[0];
      for (const candidate of SIZE_CLASSES) {
        cumulative += candidate.share;
        if (pick < cumulative) {
          sizeClass = candidate;
          break;
        }
      }
      const wanted = Math.round(
        sizeClass.min + random() * (sizeClass.max - sizeClass.min),
      );
      const bytes = Math.max(
        MIN_RECORD_BYTES,
        Math.min(wanted, targetBytes - plannedBytes, MAX_RECORD_BYTES),
      );
      const versionPick = random();
      const version =
        versionPick < options.v1Share
          ? 1
          : versionPick < options.v1Share + options.v3Share
            ? 3
            : 2;
      const index = records.length;
      records.push({
        delegationId: uuid(options.seed, 'delegation', scopeIndex, index),
        version,
        // Version 3 records keep no transcript; their bodies live in the
        // chat stream (CAN-7166 plan 3.2), so they stay small.
        bodyBytes: version === 3 ? 0 : bytes,
        chatId: `perf-delegation-chat-${String(
          Math.floor(random() * options.chatsPerScope),
        ).padStart(3, '0')}`,
        createdAt: FIXTURE_EPOCH_MS + scopeIndex * 1_000_000 + index * 1_000,
      });
      plannedBytes += version === 3 ? MIN_RECORD_BYTES : bytes;
    }
    return { ...scope, scopeIndex, records };
  });
}

function transcript(record, corpus, random) {
  const items = [];
  let bytes = 0;
  let sequence = 1;
  while (bytes < record.bodyBytes) {
    const length = Math.min(
      TRANSCRIPT_ITEM_TEXT_BYTES,
      Math.max(16, record.bodyBytes - bytes),
    );
    const offset = Math.floor(random() * (CORPUS_BYTES - length));
    items.push({
      type: sequence % 5 === 0 ? 'thinking' : 'text',
      id: uuid(record.delegationId, 'item', sequence),
      sequence,
      occurredAt: record.createdAt + sequence,
      text: corpus.slice(offset, offset + length),
    });
    bytes += length + 160;
    sequence += 1;
  }
  return items;
}

function parentOf(scope, record, toolCallId) {
  return {
    harnessId: 'claude',
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    chatId: record.chatId,
    sessionKey: `${scope.projectId}/${scope.worktreeId}/${record.chatId}`,
    turnId: `${record.delegationId}-turn`,
    toolCallId,
    runtimeGeneration: 1,
    depth: 0,
  };
}

const TASK = Object.freeze({
  modelId: 'logical-review-model',
  description: 'Review the supplied task',
  prompt: 'Read src/index.ts and identify missing error handling.',
  executionMode: 'background',
  contextPolicy: 'task_only',
  isolation: 'shared_worktree',
});

const ROUTE = Object.freeze({
  selectedModelId: 'logical-review-model',
  runtimeModelId: 'native-model',
  harnessId: 'third-harness',
  runtimeKind: 'local-sdk',
  runnerRegistrationId: 'third-local',
  runtimeVersion: '1.0',
  adapterVersion: '1',
  modelSource: 'test',
  providerType: 'test-inference',
  assignmentRevision: 'assignment-1',
  billingAuthority: 'native',
  aiCreditsRouted: false,
  capabilities: ['read', 'progress', 'resume'],
  supportedThinkingLevels: ['low', 'high'],
  capabilitySnapshotHash: 'capability-1',
  capabilityGeneration: 1,
  policyRevision: 'read-only-1',
});

function legacyRecord(scope, record, corpus, random) {
  const callKey = hex(record.delegationId, 'call');
  const settledAt = record.createdAt + 500;
  const finalText = `Fixture result for ${record.delegationId}.`;
  return {
    version: record.version,
    transcriptRevision: 2,
    notificationOnly: true,
    results: [
      {
        resultIndex: 1,
        runGeneration: 1,
        status: 'completed',
        settledAt,
        finalText,
        outputTruncated: false,
      },
    ],
    depth: 1,
    parent: parentOf(scope, record, `${record.delegationId}-spawn`),
    task: { ...TASK },
    route: { ...ROUTE },
    callKey,
    requestHash: hex(record.delegationId, 'request'),
    createdAt: record.createdAt,
    state: {
      delegationId: record.delegationId,
      runGeneration: 1,
      sequence: 2,
      status: 'completed',
      nativeSessionId: `${record.delegationId}-native`,
      startedAt: record.createdAt + 1,
      finishedAt: settledAt,
      transcript: transcript(record, corpus, random),
      finalText,
      outputTruncated: false,
      approvalPending: false,
    },
    launch: {
      version: 1,
      delegationId: record.delegationId,
      launchKey: callKey,
      runGeneration: 1,
      phase: 'settled',
      nativeSessionId: `${record.delegationId}-native`,
      terminalStatus: 'completed',
    },
    delivery: { status: 'suppressed', reason: 'automatic_delivery_removed' },
  };
}

function streamRecord(scope, record) {
  const callKey = hex(record.delegationId, 'call');
  const runGeneration = 1;
  const settledAt = record.createdAt + 500;
  const target = {
    kind: 'delegation',
    chatId: record.chatId,
    delegationId: record.delegationId,
    runGeneration,
  };
  return {
    version: 3,
    parent: parentOf(scope, record, `${record.delegationId}-spawn`),
    task: {
      ...TASK,
      description: delegationHistoryFixtureTaskDescription(record.delegationId),
      prompt: delegationHistoryFixturePrompt(record.delegationId),
    },
    callKey,
    requestHash: hex(record.delegationId, 'request'),
    createdAt: record.createdAt,
    state: {
      delegationId: record.delegationId,
      runGeneration,
      sequence: 2,
      status: 'completed',
      startedAt: record.createdAt + 1,
      finishedAt: settledAt,
      outputTruncated: false,
    },
    launch: {
      version: 1,
      delegationId: record.delegationId,
      launchKey: callKey,
      runGeneration,
      phase: 'settled',
      terminalStatus: 'completed',
    },
    delivery: { status: 'suppressed', reason: 'automatic_delivery_removed' },
    readMetadata: {
      originAt: record.createdAt,
      lastActivityAt: settledAt,
      current: { store: 'stream', target },
    },
    latestResult: {
      resultIndex: 1,
      runGeneration,
      status: 'completed',
      settledAt,
      notified: true,
    },
    cardPublication: {
      runGeneration,
      cardRevision: 1,
      promptAmended: false,
      draft: { version: 2, status: 'running', outputTruncated: false },
    },
    registration: {
      runGeneration,
      createdAt: record.createdAt,
      store: 'stream',
      origin: {
        kind: 'launch',
        anchorMessageId: delegationBlockId(record.delegationId, runGeneration),
      },
      executionMode: 'background',
    },
    receipts: { commandReceipts: [], stopReceipts: [] },
  };
}

export function delegationHistoryFixtureResultText(delegationId) {
  return `Fixture result for ${delegationId}.`;
}

export function delegationHistoryFixtureTaskDescription(delegationId) {
  return `Review fixture delegation ${delegationId}`;
}

function delegationHistoryFixturePrompt(delegationId) {
  return `${TASK.prompt} Fixture delegation ${delegationId}.`;
}

function parentMessage(record) {
  const [message] = delegationTranscriptMessages({
    ...record.state,
    parentHarnessId: record.parent.harnessId,
    parentTurnId: record.parent.turnId,
    parentToolCallId: record.parent.toolCallId,
    createdAt: record.createdAt,
    task: record.task,
    snapshot: { ...record.state, requestedModelId: record.task.modelId },
    transcript: [],
    transcriptStore: 'chat-stream-v2',
  });
  message.blocks[0].id = message.id;
  return message;
}

/** Seed format 4 with the production transcript, registry, and checkpoint writers. */
export async function seedDelegationHistoryFormat4(root, scope, tabs) {
  assertSegment(scope.projectId, 'project id');
  assertSegment(scope.worktreeId, 'worktree id');
  for (const tab of tabs) assertSegment(tab.id, 'root chat id');
  const runtime = loadFormat4Writers();
  const workspaceRoot = delegationHistoryStoreRoots(root, scope.projectId)[
    'chat-root'
  ];
  const scopeId = scope.worktreeId;
  const store = new runtime.ChatStorageV2(workspaceRoot, scopeId);
  if (store.sealing.sealed !== false) {
    throw new Error(
      `Delegation history requires plaintext chat storage: ${scopeId}`,
    );
  }
  const paths = [store.directory, store.manifestPath];
  for (const target of paths) {
    assertInsideRoot(root, target);
    if (lexists(target))
      throw new Error(`Delegation history storage already exists: ${target}`);
  }

  const revision = 1;
  const transcriptRoot = path.join(store.directory, 'transcripts');
  const log = new runtime.ChatTranscriptLog(transcriptRoot);
  const live = {
    version: 2,
    revision,
    activeTabId: tabs[0].id,
    runtimeByChatId: {},
    tabs: [],
  };
  const archive = { version: 2, revision, archived: [] };
  const recovery = {
    version: 2,
    receipts: [],
    mutationIds: [],
    removedTabIds: [],
    removedArchiveEntryIds: [],
    removedMessageIds: [],
  };
  const chatDigests = new Map();
  const records = scope.records
    .filter(({ version }) => version === 3)
    .map((planned) => streamRecord(scope, planned));
  for (const { messages, ...metadata } of tabs) {
    const cards = records
      .filter(({ parent }) => parent.chatId === metadata.id)
      .map(parentMessage);
    await log.initialize(metadata.id);
    await log.replace(metadata.id, [...cards, ...messages], revision);
    live.tabs.push({
      ...metadata,
      transcript: await log.descriptor(metadata.id),
    });
    const chatDigest = createHash('sha256');
    for await (const message of log.iterate(metadata.id)) {
      chatDigest.update(JSON.stringify(message)).update('\n');
    }
    chatDigests.set(metadata.id, chatDigest.digest('hex'));
  }
  // Same reconstruction digest as ChatStorageV2.migrate at the base revision.
  const digest = createHash('sha256').update(
    JSON.stringify({
      recovery,
      live: {
        ...live,
        tabs: live.tabs.map(({ transcript, ...tab }) => {
          void transcript;
          return tab;
        }),
      },
      archive,
    }),
  );
  for (const id of [...chatDigests.keys()].sort()) {
    digest.update(id).update('\0').update(chatDigests.get(id)).update('\n');
  }
  const writer = DELEGATION_HISTORY_FS_WRITER;
  const writeJson = (target, value) => {
    writer.mkdir(path.dirname(target));
    writer.writeFile(target, `${JSON.stringify(value)}\n`);
  };
  const [liveIndex, archiveIndex, recoveryIndex] =
    runtime.DELTA_INDEX_FILE_NAMES;
  writeJson(path.join(store.directory, liveIndex), live);
  writeJson(path.join(store.directory, archiveIndex), archive);
  writeJson(path.join(store.directory, recoveryIndex), recovery);
  writer.writeFile(path.join(store.directory, 'metadata-journal.jsonl'), '');
  writeJson(runtime.streamCatalogPath(transcriptRoot), {
    version: 1,
    checkpointRevision: revision,
    parents: {},
  });
  const { frame } = runtime.encodeDeltaJournalFrame({
    type: 'segment',
    v: 2,
    scopeId,
    baseRevision: revision,
    prev: runtime.DELTA_JOURNAL_V2_GENESIS_DIGEST,
  });
  writer.writeFile(
    path.join(store.directory, runtime.DELTA_JOURNAL_V2_FILE_NAME),
    frame,
  );
  writeJson(store.manifestPath, {
    version: 4,
    scopeId,
    migrationId: uuid(scope.projectId, scopeId, 'format4'),
    sourceRevision: revision,
    sourceDigest: digest.digest('hex'),
    cleanupComplete: true,
    journal: runtime.DELTA_JOURNAL_V2_FORMAT,
  });

  const backend = new runtime.ChatStateV2Backend(store, {
    enableFormat4: true,
    format4Promotion: () => false,
    deltaJournal: {},
  });
  try {
    await backend.load();
    for (const record of records) {
      const { target } = record.readMetadata.current;
      const { chatId, delegationId, runGeneration } = target;
      const { startedAt, finishedAt } = record.state;
      const text = delegationHistoryFixtureResultText(delegationId);
      const blockId = record.registration.origin.anchorMessageId;
      await backend.registerGeneration({
        chatId,
        delegationId,
        ...record.registration,
      });
      await backend.registerTranscriptStream(target);
      await backend.settleDelegationResult({
        target,
        settlementKey: runtime.delegationSettlementKey(
          chatId,
          delegationId,
          runGeneration,
        ),
        resultIndex: record.latestResult.resultIndex,
        outcome: { status: record.state.status, startedAt, finishedAt },
        cardDraft: record.cardPublication.draft,
        cardRevision: record.cardPublication.cardRevision,
        finalChanges: [
          {
            row: {
              id: `${blockId}:${delegationId}-result`,
              parentBlockId: record.registration.origin.anchorMessageId,
              role: 'assistant',
              timestamp: finishedAt,
              blocks: [{ type: 'text', text }],
              delegationSequence: 1,
              itemRevision: 0,
              final: true,
            },
          },
        ],
        answer: { role: 'final', text },
      });
    }
    await backend.flush();
  } finally {
    backend.releaseJournal();
    try {
      await backend.disposeArtifactMaintenance();
    } finally {
      await runtime.releaseChatScopeWriterLock(store.directory);
    }
  }
}

function templateKey(options) {
  return hex(
    String(DELEGATION_HEAVY_HISTORY_GENERATOR_VERSION),
    JSON.stringify(options),
  ).slice(0, 16);
}

function manifestFor(options, plan) {
  return {
    generatorVersion: DELEGATION_HEAVY_HISTORY_GENERATOR_VERSION,
    options,
    scopes: plan.map((scope) => {
      const roots = {};
      const versions = { v1: 0, v2: 0, v3: 0 };
      for (const record of scope.records) {
        roots[record.chatId] = (roots[record.chatId] ?? 0) + 1;
        versions[`v${record.version}`] += 1;
      }
      return {
        scopeIndex: scope.scopeIndex,
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        records: scope.records.length,
        versions,
        roots,
        bytes: 0,
        largestRecordBytes: 0,
        files: {},
      };
    }),
  };
}

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const RECORD_FILE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;

/**
 * Resolve a strict descendant of the root with no symlinks below it.
 * Use the default lexical form for paths joined to `root` and canonical
 * form for paths previously returned here. A missing tail is allowed.
 */
export function assertInsideRoot(root, target, form = 'lexical') {
  const canonical = realpathSync(root);
  const base = form === 'canonical' ? canonical : path.resolve(root);
  const relative = path.relative(base, path.resolve(target));
  if (
    relative === '' ||
    path.isAbsolute(relative) ||
    relative.split(path.sep).includes('..')
  )
    throw new Error(
      `Delegation history path escapes the benchmark root: ${target}`,
    );
  const names = relative.split(path.sep);
  let entry = canonical;
  for (const name of names) {
    entry = path.join(entry, name);
    let info;
    try {
      info = lstatSync(entry);
    } catch {
      break;
    }
    if (info.isSymbolicLink())
      throw new Error(
        `Delegation history path holds a link below the benchmark root: ${entry}`,
      );
  }
  return path.join(canonical, ...names);
}

export function assertSeededFile(root, seededPath, checkedPath) {
  const real = assertInsideRoot(root, seededPath, 'canonical');
  if (real !== checkedPath)
    throw new Error('A seeded chat file is not at its checked path');
  return real;
}

function assertSegment(value, label) {
  if (typeof value !== 'string' || !SAFE_SEGMENT.test(value))
    throw new Error(`Delegation history ${label} is not a safe id: ${value}`);
}

/** Check manifest scope IDs and paths before installing any files. */
export function resolveDelegationHistoryPaths(root, manifest, scopes) {
  if (manifest.scopes.length !== scopes.length)
    throw new Error('Delegation history manifest scopes differ from the run');
  const runsDirectories = manifest.scopes.map((scope, index) => {
    const trusted = scopes[index];
    assertSegment(scope.projectId, 'project id');
    assertSegment(scope.worktreeId, 'worktree id');
    if (
      scope.projectId !== trusted.projectId ||
      scope.worktreeId !== trusted.worktreeId
    )
      throw new Error(
        'Delegation history manifest scope ids differ from the run',
      );
    for (const name of Object.keys(scope.files ?? {}))
      if (!RECORD_FILE.test(name))
        throw new Error(`Delegation history record name is not safe: ${name}`);
    for (const chatId of Object.keys(scope.roots ?? {}))
      assertSegment(chatId, 'root chat id');
    const runsDirectory = path.join(
      delegationHistoryStorePath(
        root,
        trusted.projectId,
        trusted.worktreeId,
        'worktree-data',
      ),
      'delegation',
      'runs',
    );
    assertInsideRoot(root, runsDirectory);
    return runsDirectory;
  });
  const freshFile = (target) => {
    const real = assertInsideRoot(root, target);
    if (lexists(target))
      throw new Error(`Delegation history file already exists: ${target}`);
    return real;
  };
  const chatFile = (projectId, worktreeId) =>
    freshFile(delegationHistoryStorePath(root, projectId, worktreeId, 'chats'));
  return {
    runsDirectories,
    chatFile,
    checkpoint: freshFile(startupRepairCheckpointPath(root)),
  };
}

function lexists(target) {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function sortedEntries(object) {
  return Object.entries(object).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}

/** Seal every manifest field that drives the workload, including file digests. */
function templateSeal(manifest) {
  return hex(
    'canopy-perf-delegation-history-seal',
    String(manifest.generatorVersion),
    JSON.stringify(manifest.options),
    JSON.stringify(
      manifest.scopes.map((scope) => [
        scope.scopeIndex,
        scope.projectId,
        scope.worktreeId,
        scope.records,
        sortedEntries(scope.versions),
        sortedEntries(scope.roots),
        scope.bytes,
        scope.largestRecordBytes,
        sortedEntries(scope.files),
      ]),
    ),
  );
}

function scopeFiles(directory) {
  let records = 0;
  let bytes = 0;
  for (const name of readdirSync(directory)) {
    const info = lstatSync(path.join(directory, name));
    if (!info.isFile() || !name.endsWith('.json'))
      throw new Error(`Unexpected delegation history entry ${name}`);
    records += 1;
    bytes += info.size;
  }
  return { records, bytes };
}

/** Require matching inputs, scope files and digests, and manifest seal. */
function cachedTemplateMatches(directory, manifest, options, scopes) {
  if (
    manifest?.generatorVersion !== DELEGATION_HEAVY_HISTORY_GENERATOR_VERSION ||
    JSON.stringify(manifest.options) !== JSON.stringify(options) ||
    !Array.isArray(manifest.scopes) ||
    manifest.scopes.length !== scopes.length
  )
    return false;
  return (
    manifest.scopes.every((scope, index) => {
      const trusted = scopes[index];
      if (
        scope.scopeIndex !== index ||
        scope.projectId !== trusted.projectId ||
        scope.worktreeId !== trusted.worktreeId
      )
        return false;
      const scopeDirectory = path.join(directory, `scope-${index}`);
      if (
        !lstatSync(scopeDirectory, { throwIfNoEntry: false })?.isDirectory() ||
        [scope.files, scope.roots, scope.versions].some(
          (value) => typeof value !== 'object' || value === null,
        )
      )
        return false;
      const files = scopeFiles(scopeDirectory);
      if (files.records !== scope.records || files.bytes !== scope.bytes)
        return false;
      const names = readdirSync(scopeDirectory).sort();
      const expected = Object.keys(scope.files).sort();
      if (
        names.length !== expected.length ||
        names.some((name, position) => name !== expected[position])
      )
        return false;
      return names.every(
        (name) =>
          sha256(readFileSync(path.join(scopeDirectory, name))) ===
          scope.files[name],
      );
    }) && manifest.seal === templateSeal(manifest)
  );
}

export function ensureDelegationHeavyHistoryTemplate(cache, options, scopes) {
  validateDelegationHistoryTemplateCache(cache);
  const directory = path.join(cache, `template-${templateKey(options)}`);
  const manifestPath = path.join(directory, 'manifest.json');
  assertInsideRoot(cache, manifestPath);
  if (existsSync(manifestPath)) {
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      manifest = undefined;
    }
    let matches = false;
    try {
      matches = cachedTemplateMatches(directory, manifest, options, scopes);
    } catch {
      // Invalid metadata is a cache miss.
      matches = false;
    }
    if (matches) return { directory, manifest };
  }
  const staging = `${directory}.staging-${process.pid}`;
  for (const target of [directory, staging])
    rmSync(assertInsideRoot(cache, target), { recursive: true, force: true });
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  const plan = planDelegationHeavyHistory(options, scopes);
  const manifest = manifestFor(options, plan);
  const corpus = textCorpus(options.seed);
  for (const scope of plan) {
    const scopeDirectory = path.join(staging, `scope-${scope.scopeIndex}`);
    mkdirSync(scopeDirectory, { mode: 0o700 });
    const summary = manifest.scopes[scope.scopeIndex];
    for (const record of scope.records) {
      const random = mulberry32(seedNumber(record.delegationId, 'body'));
      const value =
        record.version === 3
          ? streamRecord(scope, record)
          : legacyRecord(scope, record, corpus, random);
      const bytes = Buffer.from(JSON.stringify(value), 'utf8');
      if (bytes.byteLength > 32 * MIB)
        throw new Error('Delegation history record exceeds the record bound');
      writeFileSync(
        path.join(scopeDirectory, `${record.delegationId}.json`),
        bytes,
        { mode: 0o600, flag: 'wx' },
      );
      summary.bytes += bytes.byteLength;
      summary.largestRecordBytes = Math.max(
        summary.largestRecordBytes,
        bytes.byteLength,
      );
      summary.files[`${record.delegationId}.json`] = sha256(bytes);
    }
  }
  manifest.seal = templateSeal(manifest);
  writeFileSync(
    path.join(staging, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { mode: 0o600, flag: 'wx' },
  );
  renameSync(staging, directory);
  return { directory, manifest };
}

export const DELEGATION_HISTORY_FS_WRITER = Object.freeze({
  mkdir: (target) => mkdirSync(target, { recursive: true, mode: 0o700 }),
  // Exclusive: never follows or replaces an existing entry.
  copyFile: (source, target) =>
    copyFileSync(source, target, fsConstants.COPYFILE_EXCL),
  writeFile: (target, data) =>
    writeFileSync(target, data, { mode: 0o600, flag: 'wx' }),
  chmod: (target, mode) => chmodSync(target, mode),
  utimes: (target, time) => utimesSync(target, time, time),
});

export function writeDelegationRepairCheckpoint(
  root,
  checkpoint,
  cutoffMs,
  writer = DELEGATION_HISTORY_FS_WRITER,
) {
  assertInsideRoot(root, checkpoint, 'canonical');
  if (lexists(checkpoint))
    throw new Error(`Delegation history file already exists: ${checkpoint}`);
  writer.writeFile(
    checkpoint,
    JSON.stringify({ version: 1, cutoff: cutoffMs }),
  );
}

export function installDelegationHeavyHistory(
  template,
  runsDirectories,
  cutoffMs,
  root,
  writer = DELEGATION_HISTORY_FS_WRITER,
) {
  if (!root) throw new Error('Delegation history install needs its root');
  const recordTime = new Date(cutoffMs - 24 * 60 * 60 * 1000);
  template.manifest.scopes.forEach((scope) => {
    const runsDirectory = runsDirectories[scope.scopeIndex];
    if (!runsDirectory)
      throw new Error('Delegation history scope has no runs directory');
    const source = path.join(template.directory, `scope-${scope.scopeIndex}`);
    assertInsideRoot(root, runsDirectory);
    writer.mkdir(runsDirectory);
    // Check both chmod targets because earlier seeds can leave wider modes.
    for (const directory of [runsDirectory, path.dirname(runsDirectory)]) {
      assertInsideRoot(root, directory);
      writer.chmod(directory, 0o700);
    }
    for (const name of readdirSync(source)) {
      if (!RECORD_FILE.test(name))
        throw new Error(`Delegation history record name is not safe: ${name}`);
      // Validate the destination before copying or changing metadata.
      const target = path.join(runsDirectory, name);
      assertInsideRoot(root, target);
      if (lexists(target))
        throw new Error(
          `Delegation history destination already exists: ${target}`,
        );
      writer.copyFile(source + path.sep + name, target);
      writer.chmod(target, 0o600);
      writer.utimes(target, recordTime);
    }
    const installed = scopeFiles(runsDirectory);
    if (installed.records !== scope.records || installed.bytes !== scope.bytes)
      throw new Error(
        `Delegation history scope ${scope.scopeIndex} installed ${installed.records} records and ${installed.bytes} bytes; the manifest has ${scope.records} and ${scope.bytes}`,
      );
  });
}
