/**
 * Bot memory stays on this computer in cloud uploads (CAN-8201, phase 02
 * R5-D04). Ambient sync and Share Run build their upload bodies from the
 * Audit Trail transcript; a Bot chat's memory tool inputs and results and
 * its injected local memory are filtered before the body is built, while a
 * non-Bot chat's body is uploaded exactly as before. The local transcript
 * itself is never changed.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentAuditEntry } from '@canopy/desktop-shared/types';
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
const mockTranscripts = new Map<string, unknown>();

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
  getTelemetrySyncMapFilePath: (): string =>
    join(mockDataDir, 'telemetry-sync-map.json'),
  getTelemetrySyncQueueFilePath: (): string =>
    join(mockDataDir, 'telemetry-sync-queue.jsonl'),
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
    loadHistory: (request: { projectId?: string }): Promise<unknown> =>
      Promise.resolve({
        entries: mockEntries.filter(
          (entry) =>
            entry.projectId === request.projectId ||
            entry.projectId === undefined,
        ),
      }),
    loadTranscript: (request: { id: string }): Promise<unknown> =>
      Promise.resolve(
        mockTranscripts.get(request.id) ?? { type: 'not_available' },
      ),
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
    const before = uploadedBodies().length;
    await telemetry
      .getTelemetrySyncService()
      .ingestSessionForShare(projectId, WORKTREE_ID, entry.chatId ?? '', null);
    const sent = uploadedBodies().slice(before).join('\n');
    expect(sent).toContain(entry.id);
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
});
