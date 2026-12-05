/**
 * Bot memory stays on this computer in cloud uploads (CAN-8201, phase 02
 * R5-D04). Ambient sync and Share Run build their upload bodies from the
 * Audit Trail transcript; a Bot chat's memory tool inputs and results and
 * its injected local memory are filtered before the body is built, while a
 * non-Bot chat's body is uploaded exactly as before. The local transcript
 * itself is never changed.
 */
import {
  chmod,
  stat,
  mkdtemp,
  rm,
  readFile,
  mkdir,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  type AgentAuditEntry,
} from '@canopy/desktop-shared/types';
import { defaultToolCounts } from '@canopy/core-runtime/observability';
import type * as TelemetrySyncModule from '../telemetry-sync-service';

const WORKTREE_ID = 'worktree-memory-1';
const BOT_PROJECT_ID = 'app-advisor';
const OTHER_PROJECT_ID = 'project-memory-1';
const NOTE = 'note-marker-8201-upload';
const RESULT = 'result-marker-8201-upload';
const INJECTED = 'injected-marker-8201-upload';
const STRUCTURED = 'structured-marker-8201-upload';
const BASH_STRUCTURED = 'bash-output-marker-8201-upload';
const SAVE = 'mcp__canopy__SaveMemory';

const mockRequestCanopyCloudJson = jest.fn<
  Promise<unknown>,
  [string, unknown]
>();
let mockDataDir = '';
const mockObservabilityListeners = new Set<(event: unknown) => void>();
const mockEntries: AgentAuditEntry[] = [];
const mockLoadedTranscriptIds: string[] = [];
const mockTranscripts = new Map<string, unknown>();
const mockSealedTranscriptEntries = new Map<string, AgentAuditEntry>();
const mockHistoryOptions: unknown[] = [];

jest.mock('../../canopy-cloud/client', () => ({
  CanopyCloudClientError: class CanopyCloudClientError extends Error {
    readonly status: number | undefined = undefined;
    readonly serverCode: string | undefined = undefined;
  },
  requestCanopyCloudJson: (path: string, init: unknown): Promise<unknown> =>
    mockRequestCanopyCloudJson(path, init),
}));
jest.mock('../../canopy-cloud/oauth-login', () => ({
  getDesktopOAuthClientDeviceId: (): Promise<string> =>
    Promise.reject(new Error('no OAuth device id in this test')),
}));
jest.mock('../../lib/canopy-cloud-account-store', () => ({
  getCanopyCloudCredentials: (): Promise<unknown> =>
    Promise.resolve({ organizations: [], teams: [] }),
}));
jest.mock('../../lib/org-billing-state', () => ({
  loadStoredOrgBillingStates: (): Promise<Record<string, never>> =>
    Promise.resolve({}),
}));
jest.mock('../../lib/paths', () => ({
  ...jest.requireActual<object>('../../lib/paths'),
  getWorkflowAuditTranscriptsDir: (): string =>
    join(mockDataDir, 'workflow-assistant-chats-v1', 'audit-transcripts'),
  getTelemetrySyncMapFilePath: (): string =>
    join(mockDataDir, 'telemetry-sync-map.json'),
  getTelemetrySyncQueueFilePath: (): string =>
    join(mockDataDir, 'agent-observability', 'telemetry-sync', 'queue.jsonl'),
}));
jest.mock('../../lib/preferences-store', () => ({
  peekPreferencesLoadError: (): null => null,
  readPreferencesFile: (): Promise<unknown> =>
    Promise.resolve({
      telemetrySharing: {
        metadata: 'private',
        transcripts: 'private',
        plans: 'off',
        summaries: 'off',
      },
      dataSharingOptInHistory: [],
    }),
}));
jest.mock('../../lib/telemetry-enforcement-state', () => ({
  emptyTelemetryEnforcementByOrganization: (): Map<string, never> =>
    new Map<string, never>(),
  loadStoredTelemetryEnforcementByOrganization: (): Promise<
    Map<string, never>
  > => Promise.resolve(new Map<string, never>()),
  recordTelemetryEnforcementReadFailure: (): void => undefined,
}));
jest.mock('../../lib/work-owner', () => ({
  resolveWorkOwnerOrganization: (): Promise<{ kind: 'none' }> =>
    Promise.resolve({ kind: 'none' }),
  workOwnerContextForSelection: (): object => ({}),
}));
jest.mock('../../lib/sidebar-items', () => ({
  readWorkspaceIndexEntry: (): Promise<unknown> =>
    Promise.resolve({ name: 'Relay project', type: 'single-repo' }),
}));
jest.mock('../../lib/workspace-persistence', () => ({
  readWorkspaceConfigDetailed: (): Promise<unknown> =>
    Promise.resolve({ config: {}, authority: 'ok', ownerMalformed: false }),
  readWorkspaceWorktrees: (): Promise<unknown[]> =>
    Promise.resolve([{ id: WORKTREE_ID, branchName: 'feature/relay' }]),
}));
jest.mock('../../lib/space-notification-scope', () => ({
  resolveSpaceNotificationScope: (): Promise<null> => Promise.resolve(null),
}));
jest.mock('../../memory/local/policy', () => ({
  resolveLocalMemoryPolicy: (): Promise<{ kind: 'unscoped' }> =>
    Promise.resolve({ kind: 'unscoped' }),
}));
jest.mock('../../local-only/policy', () => ({
  allowsAutomaticCall: (): boolean => true,
}));
jest.mock('../../observability', () => ({
  getObservabilityService: (): object => ({
    subscribe: (listener: (event: unknown) => void): (() => void) => {
      mockObservabilityListeners.add(listener);
      return () => mockObservabilityListeners.delete(listener);
    },
    recordAppDiagnostic: (): void => undefined,
    recordSessionDiagnostic: (): void => undefined,
    loadHistory: (
      request: { projectId?: string },
      options?: unknown,
    ): Promise<unknown> => {
      mockHistoryOptions.push(options);
      return Promise.resolve({
        entries: mockEntries.filter(
          (entry) =>
            entry.projectId === request.projectId ||
            entry.projectId === undefined,
        ),
      });
    },
    loadTranscript: async (request: { id: string }): Promise<unknown> => {
      mockLoadedTranscriptIds.push(request.id);
      const entry = mockSealedTranscriptEntries.get(request.id);
      if (entry) {
        // The production viewer opens sealed workflow sidecars, not legacy
        // plaintext paths. Keep a real decryptable body behind this host port
        // so removing the common telemetry loader guard leaks into the queue.
        const { workflowTranscriptIdentity, readWorkflowTranscript } =
          await import('../../observability/workflow-transcripts');
        const identity = workflowTranscriptIdentity(entry);
        if (!identity) throw new Error('Expected sealed transcript identity');
        const text = await readWorkflowTranscript(identity);
        return {
          type: 'success',
          lines: text.trimEnd().split('\n'),
          injectedPrompts: [],
          providerHint: 'claude',
          truncation: { truncated: false },
        };
      }
      return mockTranscripts.get(request.id) ?? { type: 'not_available' };
    },
  }),
}));
jest.mock('../../lib/plan-persistence', () => ({
  addPlanContentChangeListener: (): void => undefined,
  addPlanShareChangeListener: (): void => undefined,
  listTrackedPlans: (): Promise<unknown[]> => Promise.resolve([]),
  removePlanContentChangeListener: (): void => undefined,
  removePlanShareChangeListener: (): void => undefined,
}));
jest.mock('../../lib/worktree-summary-persistence', () => ({
  addWorktreeSummaryChangeListener: (): void => undefined,
  removeWorktreeSummaryChangeListener: (): void => undefined,
}));
jest.mock('../../lib/main-process-logging', () => ({
  logMainProcessWarn: (): void => undefined,
}));

type TelemetryModule = typeof TelemetrySyncModule;

function auditEntry(
  id: string,
  projectId: string,
  eventType: AgentAuditEntry['eventType'],
): AgentAuditEntry {
  return {
    id,
    eventType,
    status: 'success',
    provider: 'claude',
    label: 'Turn',
    startedAt: '2026-11-28T10:00:00.000Z',
    tokens: {
      input: 1,
      output: 1,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    },
    messageCount: 2,
    assistantMessageCount: 1,
    toolUseCount: 1,
    subAgentCount: 0,
    toolCounts: defaultToolCounts(),
    projectId,
    worktreeId: WORKTREE_ID,
    chatId: `${id}-chat`,
    hasTranscript: true,
  };
}

/** A provider transcript holding a memory call, its result and injected memory. */
function memoryTranscript(id: string): unknown {
  return {
    type: 'success',
    lines: [
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: `${id}-call`,
              name: SAVE,
              input: { content: NOTE },
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: `${id}-call`,
              content: [{ type: 'text', text: RESULT }],
            },
          ],
        },
        // The session log repeats a result as `toolUseResult`, with no name or ID.
        toolUseResult: { content: STRUCTURED },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: `${id}-bash`, name: 'Bash', input: {} },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: `${id}-bash`, content: 'ok' },
          ],
        },
        toolUseResult: { stdout: BASH_STRUCTURED },
      }),
    ],
    providerHint: 'claude',
    truncation: { truncated: false },
    injectedPrompts: [
      {
        kind: 'local_memory',
        provider: 'claude',
        applicationCondition: 'always',
        text: `<local_memory>${INJECTED}</local_memory>`,
      },
      {
        kind: 'org_memory',
        provider: 'claude',
        applicationCondition: 'always',
        text: `<local_memory>${INJECTED}</local_memory> org`,
      },
    ],
  };
}

/** Every request body sent to the telemetry ingest route so far. */
function uploadedBodies(): string[] {
  return mockRequestCanopyCloudJson.mock.calls
    .filter(([path]) => path.endsWith('/telemetry/ingest'))
    .map(([, init]) => {
      const body: unknown =
        typeof init === 'object' && init !== null
          ? Reflect.get(init, 'body')
          : undefined;
      if (typeof body !== 'string') throw new Error('Expected a JSON body');
      return body;
    });
}

describe('Bot memory in cloud uploads (CAN-8201)', () => {
  let telemetry: TelemetryModule;

  beforeEach(async () => {
    mockDataDir = await mkdtemp(join(tmpdir(), 'telemetry-bot-memory-'));
    mockRequestCanopyCloudJson.mockReset();
    mockRequestCanopyCloudJson.mockResolvedValue({
      workspace: { externalId: 'server-workspace', worktrees: [] },
    });
    mockEntries.length = 0;
    mockTranscripts.clear();
    mockSealedTranscriptEntries.clear();
    mockLoadedTranscriptIds.length = 0;
    mockHistoryOptions.length = 0;
    mockObservabilityListeners.clear();
    jest.resetModules();
    telemetry = await import('../telemetry-sync-service');
  });

  afterEach(async () => {
    await telemetry.getTelemetrySyncService().dispose();
    await rm(mockDataDir, { recursive: true, force: true });
  });

  async function ambientUpload(entry: AgentAuditEntry): Promise<string> {
    mockTranscripts.set(entry.id, memoryTranscript(entry.id));
    const service = telemetry.getTelemetrySyncService();
    await service.start();
    const before = uploadedBodies().length;
    for (const listener of Array.from(mockObservabilityListeners))
      listener({ type: 'entries', entries: [entry] });
    // The turn is queued asynchronously; wait for it before flushing.
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      await service.flushWorktreeNow(entry.projectId ?? '', WORKTREE_ID);
      if (uploadedBodies().length > before) break;
    }
    const sent = uploadedBodies().slice(before).join('\n');
    expect(sent).toContain(entry.id);
    return sent;
  }

  async function shareUpload(
    entry: AgentAuditEntry,
    projectId = entry.projectId ?? '',
  ): Promise<string> {
    mockTranscripts.set(entry.id, memoryTranscript(entry.id));
    mockEntries.push(entry);
    mockHistoryOptions.length = 0;
    const before = uploadedBodies().length;
    await telemetry
      .getTelemetrySyncService()
      .ingestSessionForShare(projectId, WORKTREE_ID, entry.chatId ?? '', null);
    const sent = uploadedBodies().slice(before).join('\n');
    expect(sent).toContain(entry.id);
    // Share Run reads history for metadata only and must never ask it to
    // open sealed workflow sidecars of sibling chats.
    expect(mockHistoryOptions.length).toBeGreaterThan(0);
    for (const options of mockHistoryOptions)
      expect(options).toEqual({ probeTranscriptAvailability: false });
    return sent;
  }

  it('keeps the transcript whole on this computer', () => {
    const transcript = JSON.stringify(memoryTranscript('local'));
    expect(transcript).toContain(NOTE);
    expect(transcript).toContain(RESULT);
    expect(transcript).toContain(INJECTED);
    expect(transcript).toContain(STRUCTURED);
  });

  it("filters a Bot chat's memory text out of the ambient sync body", async () => {
    const sent = await ambientUpload(
      auditEntry('bot-ambient', BOT_PROJECT_ID, 'app_advisor'),
    );
    expect(sent).not.toContain(NOTE);
    expect(sent).not.toContain(RESULT);
    expect(sent).not.toContain(INJECTED);
    expect(sent).not.toContain(STRUCTURED);
    expect(sent).toContain(BASH_STRUCTURED);
    expect(sent).toContain('SaveMemory');
  });

  it("filters a Bot chat's memory text out of the Share Run body", async () => {
    const sent = await shareUpload(
      auditEntry('bot-share', BOT_PROJECT_ID, 'app_advisor'),
    );
    expect(sent).not.toContain(NOTE);
    expect(sent).not.toContain(RESULT);
    expect(sent).not.toContain(INJECTED);
    expect(sent).not.toContain(STRUCTURED);
    expect(sent).toContain(BASH_STRUCTURED);
  });

  it('fails closed for a chat turn whose project is not recorded', async () => {
    const entry = auditEntry(
      'unknown-share',
      OTHER_PROJECT_ID,
      'worktree_chat',
    );
    const sent = await shareUpload(
      { ...entry, projectId: undefined },
      OTHER_PROJECT_ID,
    );
    expect(sent).not.toContain(NOTE);
    expect(sent).not.toContain(RESULT);
    expect(sent).not.toContain(STRUCTURED);
  });

  it("uploads a non-Bot chat's body exactly as before", async () => {
    const ambient = await ambientUpload(
      auditEntry('other-ambient', OTHER_PROJECT_ID, 'worktree_chat'),
    );
    expect(ambient).toContain(NOTE);
    expect(ambient).toContain(RESULT);
    const share = await shareUpload(
      auditEntry('other-share', OTHER_PROJECT_ID, 'worktree_chat'),
    );
    expect(share).toContain(NOTE);
    expect(share).toContain(RESULT);
    expect(share).toContain(STRUCTURED);
    expect(share).toContain(BASH_STRUCTURED);
    // Only org memory is ever prepended; its text is unchanged for non-Bot.
    expect(share).toContain(INJECTED);
  });
  // Without loadTranscriptBody's shared workflow guard both sealed bodies
  // are opened by the viewer port and persisted just like the ordinary turn.
  it.each(['sealed', 'legacy'] as const)(
    'never loads or persists %s workflow turn or title-helper bodies while ordinary transcript sharing stays on',
    async (format) => {
      const secret = 'workflow-audit-telemetry-secret-01e1';
      const ordinaryText = 'ordinary-audit-body-01e1';
      const entries = [
        auditEntry(
          'workflow-turn',
          PIPELINE_EDITOR_PROJECT_ID,
          'pipeline_editor',
        ),
        auditEntry(
          'workflow-title',
          PIPELINE_EDITOR_PROJECT_ID,
          'chat_summary',
        ),
        auditEntry('ordinary-turn', OTHER_PROJECT_ID, 'worktree_chat'),
      ];
      const { createWorkflowSealedStorage } =
        await import('../../pipeline-editor/workflow-sealed-storage');
      const { setChatScopeSealedStorageForTesting } =
        await import('../../lib/chat-scope-file-codec');
      const {
        appendWorkflowTranscript,
        workflowTranscriptIdentity,
        readWorkflowTranscript,
        workflowTranscriptPath,
      } = await import('../../observability/workflow-transcripts');
      setChatScopeSealedStorageForTesting(
        createWorkflowSealedStorage({
          keysFilePath: join(mockDataDir, 'telemetry-test-vault.bin'),
          encryption: {
            assertCanRead: (): void => undefined,
            assertCanWrite: (): void => undefined,
            encrypt: (text): Buffer => Buffer.from(text),
            decrypt: (bytes): string => bytes.toString('utf8'),
          },
        }),
      );
      const { getAgentObservabilityTranscriptFilePath } =
        await import('../../lib/paths');
      const legacyPaths: string[] = [];
      for (const entry of entries) {
        if (
          format === 'legacy' &&
          entry.projectId === PIPELINE_EDITOR_PROJECT_ID
        ) {
          const path = getAgentObservabilityTranscriptFilePath(entry);
          const line = JSON.stringify({ type: 'result', result: secret });
          legacyPaths.push(path);
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, line + '\n');
          mockTranscripts.set(entry.id, {
            type: 'success',
            lines: (await readFile(path, 'utf8')).trimEnd().split('\n'),
            injectedPrompts: [],
            providerHint: 'claude',
            truncation: { truncated: false },
          });
          continue;
        }
        const identity = workflowTranscriptIdentity(entry);
        if (identity) {
          mockSealedTranscriptEntries.set(entry.id, entry);
          await appendWorkflowTranscript(identity, [
            JSON.stringify({ type: 'result', result: secret }),
          ]);
          // Prove the fixture can leak if the loader policy is removed, and
          // prove its source is ciphertext, not an already-redacted empty stub.
          expect(await readWorkflowTranscript(identity)).toContain(secret);
          expect(
            (await readFile(workflowTranscriptPath(identity))).includes(
              Buffer.from(secret),
            ),
          ).toBe(false);
        } else {
          mockTranscripts.set(entry.id, {
            type: 'success',
            lines: [JSON.stringify({ type: 'result', result: ordinaryText })],
            injectedPrompts: [],
            providerHint: 'claude',
            truncation: { truncated: false },
          });
        }
      }
      // Keep auto-flush from draining the durable queue, while permitting all
      // asynchronous handleTurn I/O to finish under real filesystem calls.
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      try {
        const service = telemetry.getTelemetrySyncService();
        await service.start();
        for (const listener of mockObservabilityListeners)
          listener({ type: 'entries', entries });
        const queuePath = join(
          mockDataDir,
          'agent-observability',
          'telemetry-sync',
          'queue.jsonl',
        );
        let queue = Buffer.alloc(0);
        for (let attempt = 0; attempt < 200; attempt += 1) {
          queue = await readFile(queuePath).catch(() => Buffer.alloc(0));
          if (
            queue.includes(Buffer.from(ordinaryText)) &&
            entries.every((entry) => queue.includes(Buffer.from(entry.id)))
          )
            break;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        for (const entry of entries)
          expect(queue.toString('utf8')).toContain(entry.id);
        expect(mockLoadedTranscriptIds).toEqual(['ordinary-turn']);
        expect(queue.toString('utf8')).toContain(ordinaryText);
        expect(queue.includes(Buffer.from(secret))).toBe(false);
        expect(queue.includes(Buffer.from(secret, 'utf16le'))).toBe(false);
      } finally {
        await telemetry.getTelemetrySyncService().dispose();
        setChatScopeSealedStorageForTesting(null);
        for (const path of legacyPaths) await rm(path, { force: true });
        jest.useRealTimers();
      }
    },
  );

  // Queues written before workflow bodies were excluded are restored on start.
  it.each([
    ['items', 'succeeds'],
    ['legacy', 'succeeds'],
    ['items', 'fails once'],
  ] as const)(
    'strips workflow bodies from %s queue items restored after an upgrade when the rewrite %s',
    async (format, rewrite) => {
      const secret = 'restored-workflow-telemetry-secret-01e1';
      const ordinaryText = 'restored-ordinary-body-01e1';
      const { mapAuditEntryToTurnPayload } =
        await import('@canopy/desktop-shared/lib/telemetry-mapping');
      const turn = (
        entry: AgentAuditEntry,
        body: string,
      ): Record<string, unknown> => {
        const payload = mapAuditEntryToTurnPayload(entry, {
          transcriptBody: JSON.stringify({ type: 'result', result: body }),
        });
        if (!payload?.body) throw new Error('Expected a turn with a body');
        return { ...payload, contentHash: 'queued-before-upgrade' };
      };
      const line = (
        projectId: string,
        turns: Record<string, unknown>[],
      ): string =>
        JSON.stringify({
          version: 2,
          projectId,
          worktreeId: WORKTREE_ID,
          workspaceName: 'Relay project',
          workspaceType: 'single-repo',
          branchName: 'feature/relay',
          ...(format === 'items'
            ? {
                turns: [],
                items: {
                  turns: turns.map((value) => ({
                    id: String(value.clientTurnId),
                    value,
                    capturedAt: '2026-11-28T10:00:00.000Z',
                  })),
                },
              }
            : { turns }),
        });
      const queuePath = join(
        mockDataDir,
        'agent-observability',
        'telemetry-sync',
        'queue.jsonl',
      );
      await mkdir(dirname(queuePath), { recursive: true });
      await writeFile(
        queuePath,
        [
          line(PIPELINE_EDITOR_PROJECT_ID, [
            turn(
              auditEntry(
                'restored-workflow-turn',
                PIPELINE_EDITOR_PROJECT_ID,
                'pipeline_editor',
              ),
              secret,
            ),
            turn(
              auditEntry(
                'restored-workflow-title',
                PIPELINE_EDITOR_PROJECT_ID,
                'chat_summary',
              ),
              secret,
            ),
          ]),
          line(OTHER_PROJECT_ID, [
            turn(
              auditEntry(
                'restored-ordinary-turn',
                OTHER_PROJECT_ID,
                'worktree_chat',
              ),
              ordinaryText,
            ),
          ]),
        ].join('\n') + '\n',
      );
      const seeded = await readFile(queuePath, 'utf8');
      // A read-only queue directory makes the atomic rewrite fail before it
      // replaces anything, while an in-place overwrite of the still-writable
      // file would succeed and could be interrupted after truncation.
      if (rewrite === 'fails once') await chmod(dirname(queuePath), 0o500);
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      try {
        const service = telemetry.getTelemetrySyncService();
        await service.start();
        const onDisk = await readFile(queuePath, 'utf8');
        if (rewrite === 'fails once') {
          // Startup still completed and the previous queue, including the
          // unrelated ordinary turn, is untouched until the retry succeeds.
          expect(onDisk).toBe(seeded);
          await chmod(dirname(queuePath), 0o700);
        } else {
          expect(onDisk).toContain('restored-workflow-turn');
          expect(onDisk).toContain('restored-workflow-title');
          expect(onDisk).not.toContain(secret);
          expect(onDisk).toContain(ordinaryText);
        }
        const before = uploadedBodies().length;
        await service.flushWorktreeNow(PIPELINE_EDITOR_PROJECT_ID, WORKTREE_ID);
        const sent = uploadedBodies().slice(before).join('\n');
        expect(sent).toContain('restored-workflow-turn');
        expect(sent).toContain('restored-workflow-title');
        expect(sent).not.toContain(secret);
        expect(sent).not.toContain('queued-before-upgrade');
        expect(await readFile(queuePath, 'utf8')).not.toContain(secret);
        // The atomic rewrite keeps the queue owner-only.
        expect((await stat(queuePath)).mode & 0o777).toBe(0o600);
      } finally {
        await chmod(dirname(queuePath), 0o700).catch(() => undefined);
        await telemetry.getTelemetrySyncService().dispose();
        jest.useRealTimers();
      }
    },
  );
});
