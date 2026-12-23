import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CanopyAppDriver } from './canopyApp.mjs';
import { seedDemoWorkspaces } from './demoWorkspaces.mjs';
import { closeCanopy, launchCanopy } from './launchCanopy.mjs';
import {
  readDelegationStreamDescriptor,
  readDelegationStreamRows,
} from './readChatStorage.mjs';

const PROJECT = 'demo-ts-pnpm-vite';
const WORKTREE = 'demo-main';
const CHAT_ID = 'startup-repair-unopened-chat';
const DELEGATION_ID = '00000000-0000-4000-8000-000000000036';
const RUN_GENERATION = 3;
const CREATED_AT = 1_788_825_601_000;
const CALL_KEY = '6'.repeat(64);
const REQUEST_HASH = '7'.repeat(64);

const TARGET = Object.freeze({
  kind: 'delegation',
  chatId: CHAT_ID,
  delegationId: DELEGATION_ID,
  runGeneration: RUN_GENERATION,
});

const ANCHOR_MESSAGE_ID = `delegated-agent-${DELEGATION_ID}-run-${RUN_GENERATION}`;
const PROMPT = 'Retain this stream for startup repair.';

function routeSnapshot() {
  return {
    selectedModelId: 'sonnet',
    selectedModelLabel: 'Claude Sonnet',
    runtimeModelId: 'claude-sonnet-4-6',
    runtimeModelLabel: 'Claude Sonnet 4.6',
    harnessId: 'claude',
    runtimeKind: 'local-sdk',
    runnerRegistrationId: 'claude-local',
    runtimeVersion: '1',
    adapterVersion: '1',
    modelSource: 'test',
    providerType: 'test',
    assignmentRevision: 'a1',
    billingAuthority: 'native',
    aiCreditsRouted: false,
    capabilities: ['read'],
    supportedThinkingLevels: ['low'],
    capabilitySnapshotHash: 'c1',
    capabilityGeneration: 1,
    policyRevision: 'p1',
  };
}

function runningDraft(status = 'pending') {
  return {
    version: 2,
    status,
    outputTruncated: false,
    prompt: PROMPT,
    nestedDelegation: 'not_enabled',
    childDelegationIds: [],
    routeSnapshot: routeSnapshot(),
  };
}

function startupRepairTab() {
  const card = {
    type: 'delegated_agent_call',
    delegationId: DELEGATION_ID,
    agentBlockId: ANCHOR_MESSAGE_ID,
    runGeneration: RUN_GENERATION,
    status: 'pending',
    outputTruncated: false,
    transcriptStore: 'chat-stream-v2',
    sequence: 5,
    parentHarnessId: 'claude',
    parentTurnId: 'stream-request',
    parentToolCallId: 'startup-repair-spawn',
    selectedModelId: 'sonnet',
    runtimeModelId: 'claude-sonnet-4-6',
    targetHarnessId: 'claude',
    routeSnapshot: routeSnapshot(),
    description: 'Repair the retained startup stream',
    prompt: `${PROMPT}`,
    executionMode: 'background',
    createdAt: CREATED_AT,
  };
  return {
    id: CHAT_ID,
    title: 'Startup stream repair fixture',
    providerType: 'claude',
    createdAt: new Date(CREATED_AT).toISOString(),
    messages: [
      {
        id: 'startup-repair-request',
        role: 'user',
        timestamp: CREATED_AT - 1000,
        blocks: [{ type: 'text', text: PROMPT }],
      },
      {
        id: card.agentBlockId,
        role: 'assistant',
        timestamp: CREATED_AT,
        blocks: [card],
      },
    ],
  };
}

function startupRepairDelegationRecord() {
  const { prompt: _prompt, ...draft } = runningDraft('pending');
  void _prompt;
  return {
    version: 3,
    parent: {
      harnessId: 'claude',
      projectId: PROJECT,
      worktreeId: WORKTREE,
      chatId: CHAT_ID,
      sessionKey: `${PROJECT}/${WORKTREE}/${CHAT_ID}`,
      turnId: 'startup-repair-turn',
      toolCallId: 'startup-repair-spawn',
      runtimeGeneration: 1,
      depth: 0,
    },
    task: {
      modelId: 'sonnet',
      description: 'Repair the retained startup stream',
      prompt: PROMPT,
      executionMode: 'background',
      contextPolicy: 'task_only',
      isolation: 'shared_worktree',
    },
    callKey: CALL_KEY,
    requestHash: REQUEST_HASH,
    createdAt: CREATED_AT,
    state: {
      delegationId: DELEGATION_ID,
      runGeneration: RUN_GENERATION,
      sequence: 1,
      status: 'running',
      startedAt: CREATED_AT + 1,
      outputTruncated: false,
    },
    launch: {
      version: 1,
      delegationId: DELEGATION_ID,
      launchKey: CALL_KEY,
      runGeneration: RUN_GENERATION,
      phase: 'starting',
    },
    delivery: { status: 'unclaimed' },
    readMetadata: {
      originAt: CREATED_AT,
      lastActivityAt: CREATED_AT + 1,
      current: {
        store: 'stream',
        target: TARGET,
      },
    },
    registration: {
      runGeneration: RUN_GENERATION,
      createdAt: CREATED_AT,
      store: 'stream',
      origin: { kind: 'launch', anchorMessageId: ANCHOR_MESSAGE_ID },
      executionMode: 'background',
    },
    receipts: { commandReceipts: [], stopReceipts: [] },
    cardPublication: {
      runGeneration: RUN_GENERATION,
      cardRevision: 1,
      promptAmended: true,
      draft,
    },
  };
}

/**
 * Seed the isolated data root directly on disk before launch: format-4 parent
 * chat + open child stream + retained v3 delegation record in `delegation/runs`.
 */
async function seedStartupRepairDataRoot(userDataDir) {
  const { require: tsRequire } = await import('tsx/cjs/api');
  const { ChatStateV2Repository } = tsRequire(
    '../../../../packages/core-runtime/src/node/chat/state/services/chat-state-v2-repository.ts',
    import.meta.url,
  );
  const { releaseChatScopeWriterLock } = tsRequire(
    '../../../../packages/core-runtime/src/node/chat/storage/chat-delta-journal/writer-lock.ts',
    import.meta.url,
  );
  const { worktreeStorageKey } = tsRequire(
    '../../../../packages/core-runtime/src/node/w5/worktree-storage-keys.ts',
    import.meta.url,
  );
  const { STORAGE_OWNERSHIP } = tsRequire(
    '../../../../packages/core-runtime/src/storage/index.ts',
    import.meta.url,
  );
  const { installDaemonChatHostPorts } = tsRequire(
    '../../../core-daemon/src/chat-host-ports.ts',
    import.meta.url,
  );
  const { installDaemonWorktreeRowSource } = tsRequire(
    '../../../core-daemon/src/worktree-row-source.ts',
    import.meta.url,
  );

  const releaseRows = installDaemonWorktreeRowSource(userDataDir);
  const releasePorts = installDaemonChatHostPorts({
    dataRoot: userDataDir,
    toolsNamespace: 'canopy',
  });
  const storageKey = worktreeStorageKey(PROJECT, WORKTREE);
  const storedScope = { projectId: PROJECT, worktreeId: storageKey };
  const scopeDir = path.join(
    userDataDir,
    'workspaces',
    PROJECT,
    'chat-storage-v2',
    storageKey,
  );
  const repository = new ChatStateV2Repository({
    writerPrincipal: 'daemon',
    ownershipRows: STORAGE_OWNERSHIP,
    enableFormat4: true,
    deltaJournalIncrementalStreamMetadata: true,
  });
  try {
    await repository.transact(
      storedScope,
      [{ type: 'tab.created', tab: startupRepairTab() }],
      { source: 'renderer-command', mutationId: 'e2e-startup-repair-tab-v1' },
    );
    await repository.registerGeneration(storedScope, {
      chatId: CHAT_ID,
      delegationId: DELEGATION_ID,
      runGeneration: RUN_GENERATION,
      createdAt: CREATED_AT,
      store: 'stream',
      origin: { kind: 'launch', anchorMessageId: ANCHOR_MESSAGE_ID },
      executionMode: 'background',
    });
    await repository.openChildStream(storedScope, TARGET);
    await repository.updateCardState(storedScope, {
      target: TARGET,
      cardRevision: 1,
      cardDraft: runningDraft('pending'),
    });
    await repository.commitChildStream(
      storedScope,
      TARGET,
      'e2e-startup-repair-row-v1',
      [
        {
          id: 'startup-repair-row',
          role: 'assistant',
          timestamp: CREATED_AT,
          parentBlockId: ANCHOR_MESSAGE_ID,
          delegationSequence: 0,
          itemRevision: 0,
          final: true,
          blocks: [{ type: 'text', text: 'Persisted startup repair row.' }],
        },
      ],
    );
  } finally {
    await repository.drainAll();
    await releaseChatScopeWriterLock(scopeDir);
    releasePorts();
    releaseRows();
  }

  const workspaceRoot = path.join(userDataDir, 'workspaces', PROJECT);
  const runsDirectory = path.join(
    workspaceRoot,
    'worktree-data',
    storageKey,
    'delegation',
    'runs',
  );
  mkdirSync(runsDirectory, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(runsDirectory, 0o700);
  const recordPath = path.join(runsDirectory, `${DELEGATION_ID}.json`);
  writeFileSync(recordPath, JSON.stringify(startupRepairDelegationRecord()), {
    encoding: 'utf8',
    mode: 0o600,
  });
  if (process.platform !== 'win32') chmodSync(recordPath, 0o600);

  return { workspaceRoot, storageKey, runsDirectory, recordPath };
}

function readStreamDescriptorSummary(workspaceRoot, storageKey) {
  const descriptor = readDelegationStreamDescriptor(
    workspaceRoot,
    storageKey,
    TARGET,
  );
  if (!descriptor) return null;
  const cardState = descriptor.cardState;
  const cardStatus =
    cardState?.version === 2
      ? (cardState.canonical?.status ?? cardState.status)
      : cardState?.status;
  return {
    status: descriptor.status,
    committedRowCount: descriptor.committedRowCount,
    streamRevision: descriptor.streamRevision,
    cardStatus,
    cardRevision: cardState?.version === 2 ? cardState.cardRevision : undefined,
  };
}

/**
 * Read the retained delegation and parent card through daemon-owned read APIs
 * without opening a chat tab or starting a delegation actor.
 */
async function readDaemonStartupRepairState(window) {
  return window.evaluate(
    async ({ projectId, worktreeId, chatId, delegationId, runGeneration }) => {
      const [tree, page, parent] = await Promise.all([
        window.api.managedDelegation.tree({ projectId, worktreeId, chatId }),
        window.api.managedDelegation.transcriptPage({
          projectId,
          worktreeId,
          chatId,
          delegationId,
          runGeneration,
          limit: 20,
        }),
        window.api.chat.getTranscriptPage({ projectId, worktreeId, chatId }),
      ]);
      const entry = tree.ok
        ? (tree.entries.find(
            (candidate) => candidate.snapshot?.delegationId === delegationId,
          ) ?? null)
        : null;
      const card = (parent?.messages ?? [])
        .flatMap((message) => message.blocks ?? [])
        .find(
          (block) =>
            block?.type === 'delegated_agent_call' &&
            block.delegationId === delegationId &&
            block.runGeneration === runGeneration,
        );
      return {
        treeOk: tree.ok,
        treeEntry: entry
          ? {
              runGeneration: entry.runGeneration,
              status: entry.snapshot?.status ?? null,
              runSettledAt: entry.runSettledAt ?? null,
            }
          : null,
        transcriptPage: page.ok
          ? {
              ok: true,
              runGeneration: page.runGeneration,
              status: page.snapshot?.status ?? null,
              items: (page.items ?? []).map((item) => ({
                type: item.type,
                text: 'text' in item ? item.text : null,
              })),
            }
          : { ok: false, code: page.code ?? null },
        card: card
          ? {
              status: card.status,
              runGeneration: card.runGeneration,
            }
          : null,
      };
    },
    {
      projectId: PROJECT,
      worktreeId: WORKTREE,
      chatId: CHAT_ID,
      delegationId: DELEGATION_ID,
      runGeneration: RUN_GENERATION,
    },
  );
}

test('startup stream repair settles a never-opened stream card after restart', async () => {
  test.setTimeout(180_000);
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), 'canopy-startup-stream-repair-'),
  );
  seedDemoWorkspaces({ userDataDir, apps: ['ts-pnpm-vite'] });
  const seeded = await seedStartupRepairDataRoot(userDataDir);
  const baseEnv = {
    CANOPY_E2E_CHAT_FORMAT4: '1',
    CANOPY_E2E_STARTUP_STREAM_REPAIR: '0',
  };
  let electronApp;

  try {
    electronApp = (await launchCanopy({ userDataDir, env: baseEnv }))
      .electronApp;
    const firstWindow = await electronApp.firstWindow();
    const firstDriver = new CanopyAppDriver(firstWindow);
    await firstDriver.waitForShell({ timeout: 30_000 });

    await expect
      .poll(() => readDaemonStartupRepairState(firstWindow), {
        timeout: 30_000,
      })
      .toMatchObject({
        treeOk: true,
        treeEntry: {
          runGeneration: RUN_GENERATION,
          status: 'pending',
        },
        transcriptPage: {
          ok: true,
          runGeneration: RUN_GENERATION,
          status: 'pending',
        },
        card: { status: 'pending', runGeneration: RUN_GENERATION },
      });
    const before = await readDaemonStartupRepairState(firstWindow);
    const beforeRecord = JSON.parse(readFileSync(seeded.recordPath, 'utf8'));
    expect(beforeRecord.state.status).toBe('running');
    expect(
      readStreamDescriptorSummary(seeded.workspaceRoot, seeded.storageKey),
    ).toMatchObject({
      status: 'open',
      committedRowCount: 1,
      cardStatus: 'pending',
    });
    expect(
      readDelegationStreamRows(seeded.workspaceRoot, seeded.storageKey, TARGET),
    ).toMatchObject([
      {
        id: 'startup-repair-row',
        itemRevision: 0,
        final: true,
      },
    ]);

    // The target worktree/chat is never navigated to before or after restart.
    await closeCanopy(electronApp, userDataDir, { keepUserData: true });
    electronApp = (
      await launchCanopy({
        userDataDir,
        env: {
          ...baseEnv,
          CANOPY_E2E_STARTUP_STREAM_REPAIR: '1',
        },
      })
    ).electronApp;
    const window = await electronApp.firstWindow();
    const driver = new CanopyAppDriver(window);
    await driver.waitForShell({ timeout: 30_000 });

    // CAN-9908 / CAN-9909: the daemon runs the repair pass and owns reads of
    // delegation_records. Poll daemon-owned reads and the on-disk stream
    // descriptor until the retained run settles without opening the chat or
    // creating a live scope actor.
    await expect
      .poll(
        async () => {
          const state = await readDaemonStartupRepairState(window);
          const descriptor = readStreamDescriptorSummary(
            seeded.workspaceRoot,
            seeded.storageKey,
          );
          return {
            treeStatus: state.treeEntry?.status ?? null,
            descriptorStatus: descriptor?.status ?? null,
          };
        },
        { timeout: 60_000 },
      )
      .toMatchObject({
        treeStatus: expect.stringMatching(/^(?:completed|interrupted)$/),
        descriptorStatus: 'settled',
      });

    const after = await readDaemonStartupRepairState(window);
    expect(after).toMatchObject({
      treeOk: true,
      treeEntry: {
        runGeneration: RUN_GENERATION,
      },
      transcriptPage: {
        ok: true,
        runGeneration: RUN_GENERATION,
        status: after.treeEntry.status,
        items: before.transcriptPage.items,
      },
      card: { runGeneration: RUN_GENERATION },
    });
    expect(['completed', 'interrupted']).toContain(after.treeEntry.status);
    const afterDescriptor = readStreamDescriptorSummary(
      seeded.workspaceRoot,
      seeded.storageKey,
    );
    expect(afterDescriptor).toMatchObject({
      status: 'settled',
      committedRowCount: 1,
      cardStatus: after.treeEntry.status,
    });
    expect(['pending', afterDescriptor.cardStatus]).toContain(
      after.card.status,
    );

    const rewrittenRecord = JSON.parse(readFileSync(seeded.recordPath, 'utf8'));
    expect(rewrittenRecord.state.status).toBe(after.treeEntry.status);
    expect(
      readDelegationStreamRows(seeded.workspaceRoot, seeded.storageKey, TARGET),
    ).toMatchObject([
      {
        id: 'startup-repair-row',
        itemRevision: 0,
        final: true,
      },
    ]);

    await expect(window.getByTestId('panel-content-chat')).toHaveCount(0);
    const targetSessions = await window.evaluate(
      async ({ projectId, worktreeId, chatId }) => {
        const active = await window.api.chat.activeSessions({
          projectId,
          worktreeId,
        });
        return (active.sessions ?? []).filter(
          (session) => session.chatId === chatId,
        );
      },
      { projectId: PROJECT, worktreeId: WORKTREE, chatId: CHAT_ID },
    );
    expect(targetSessions).toEqual([]);
  } finally {
    if (electronApp) await closeCanopy(electronApp, userDataDir);
  }
});
