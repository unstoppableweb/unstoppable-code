import type * as InMemoryApprovalDaemonModule from '../../__tests__/helpers/in-memory-approval-daemon';
import type { AgentActionCall, AiGatewayAction } from '@canopy/agent-actions';
import type { ApprovalRequestEvent } from '@canopy/desktop-shared/types';
import type { CanopyInjectedToolRuntime } from '../../canopy-tools/core';
import { sharedApprovalDaemon } from '../../__tests__/helpers/in-memory-approval-daemon';
import {
  resetPendingApprovalsForTests,
  resolveApproval,
} from '../../approvals/pending-approvals';
import { advanceApprovalAuthorityRevision } from '../../approvals/rule-revisions';
import {
  resetDesktopChatWaitsForTest,
  setDesktopChatWaitPresence,
} from '../../chat-waits/desktop-chat-waits';
import { executeDesktopAiGateway } from '../desktop-ai-gateway';

const PERSONAL_ORG = '11111111-1111-4111-8111-111111111111';
const LITELLM_GATEWAY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BOB_GATEWAY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GATEWAY_MODEL = (id: string): unknown => ({
  id,
  gatewayId: id,
  label: id,
  harness: 'codex',
  contextWindow: 200000,
  supportedThinkingLevels: ['off'],
  toolSchemaProfile: 'standard',
});
/** The Personal list a server that keeps lists answers (CAN-10012). */
const mockList = {
  organizationId: PERSONAL_ORG,
  gateways: [
    {
      gatewayId: LITELLM_GATEWAY,
      displayName: 'LiteLLM',
      baseUrl: 'https://litellm.example.test',
      kind: 'litellm',
      models: [GATEWAY_MODEL('p-litellm')],
      enabled: true,
      isDefault: true,
      revision: 'rev-litellm',
    },
    {
      gatewayId: BOB_GATEWAY,
      displayName: 'IBM Bob',
      baseUrl: 'https://bob.example.test',
      kind: 'ibm-bob',
      models: [GATEWAY_MODEL('p-bob')],
      enabled: true,
      isDefault: false,
      revision: 'rev-bob',
    },
  ],
  revision: 'list-revision',
  onlyThisGateway: false,
  promptCachePassthrough: true,
  useInCloudChats: true,
  canAddGateway: true,
};
const mockWrite = jest.fn(
  (...request: unknown[]): Promise<unknown> =>
    Promise.resolve(
      request.length > 0 ? { ok: true, result: mockList } : { ok: false },
    ),
);

// The production core-daemon approval module behind main's route, in-process:
// only the transport is replaced (CAN-9909).
jest.mock(
  '../../canopy-runtime/daemon-approval-pending-route',
  (): unknown =>
    jest
      .requireActual<
        typeof InMemoryApprovalDaemonModule
      >('../../__tests__/helpers/in-memory-approval-daemon')
      .sharedApprovalDaemon().route,
);
jest.mock('../../feature-flags', (): unknown => ({
  getFeatureFlagService: (): object => ({ isEnabled: (): boolean => true }),
}));
jest.mock('../../lib/canopy-cloud-account-store', (): unknown => ({
  readCanopyCloudAccountWithStatus: (): Promise<unknown> =>
    Promise.resolve({
      status: 'ok',
      entry: {
        account: { id: 'account-1' },
        personalOrganizationId: '11111111-1111-4111-8111-111111111111',
        capabilities: ['ai-gateway-list-v1'],
      },
    }),
  subscribeCanopyCloudAccountChanges: (): (() => void) => () => undefined,
}));
jest.mock('../../canopy-cloud/settings-session', (): unknown => ({
  acquireSettingsBridgeSession: (): Promise<unknown> =>
    Promise.resolve({ ensureReady: (): Promise<void> => Promise.resolve() }),
}));
jest.mock('../../canopy-cloud/settings-client', (): unknown => ({
  executeSettingsOperation: (
    _session: unknown,
    name: string,
  ): Promise<unknown> =>
    Promise.resolve(
      name === 'account.settings.ai-gateways.list'
        ? mockList
        : { gateway: null },
    ),
}));
jest.mock('../../services/ai-gateway-settings', (): unknown => ({
  authorizeDesktopGatewayScope: (): Promise<void> => Promise.resolve(),
  connectDesktopGateway: jest.fn(),
}));
jest.mock('../../services/account-organization-settings-host', (): unknown => ({
  getAccountOrganizationSettingsService: (): object => ({ write: mockWrite }),
}));
jest.mock('../../observability/ingest', (): unknown => ({
  getExecutionObservabilityIngest: (): object => ({
    pauseChatTurn: jest.fn(),
    resumeChatTurn: jest.fn(),
  }),
}));
jest.mock('../../services/attention-tracker', (): unknown => ({
  getAttentionTracker: (): object => ({ mark: jest.fn(), clear: jest.fn() }),
}));
jest.mock('../../lib/main-process-logging', (): unknown => ({
  logMainProcessWarn: jest.fn(),
  logMainProcessError: jest.fn(),
}));

const SCOPE = {
  workspaceId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};
const IDENTITY = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};
const ACTION: AiGatewayAction = {
  type: 'settings.ai_gateway.update',
  scope: { kind: 'personal', expectedOrganizationId: PERSONAL_ORG },
  expectedRevision: 'absent',
  patch: { enabled: false },
};

const send = jest.fn<void, [string, ...unknown[]]>();
const settingsWindow = {
  isDestroyed: (): boolean => false,
  webContents: {
    id: 7,
    isDestroyed: (): boolean => false,
    isCrashed: (): boolean => false,
    send,
    mainFrame: { detached: false, isDestroyed: (): boolean => false },
  },
};
const call = {
  scope: SCOPE,
  host: { settingsWindow: () => settingsWindow },
} as unknown as AgentActionCall<CanopyInjectedToolRuntime>;
const responder = { id: 'webcontents:7', owners: [settingsWindow.webContents] };

function cards(): ApprovalRequestEvent[] {
  return send.mock.calls
    .filter(([channel]) => channel === 'approval:request')
    .map(([, payload]) => payload as ApprovalRequestEvent);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!condition()) throw new Error('condition never held');
}

beforeEach(() => {
  send.mockClear();
  mockWrite.mockClear();
  resetDesktopChatWaitsForTest();
});

afterEach(() => {
  resetPendingApprovalsForTests();
  sharedApprovalDaemon().disconnect();
  setDesktopChatWaitPresence(null);
});

describe('AI gateway save prompt through the approval broker', () => {
  it('fails at once with no eligible client and saves nothing', async () => {
    setDesktopChatWaitPresence({
      getMainWindow: () => null,
      remoteControllerAttached: () => false,
    });

    await expect(executeDesktopAiGateway(ACTION, call)).rejects.toThrow(
      'approval_no_client',
    );
    expect(cards()).toEqual([]);
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('refuses an allow from an older revision and saves only on a current one', async () => {
    setDesktopChatWaitPresence({
      getMainWindow: () => settingsWindow,
      remoteControllerAttached: () => false,
    });
    const saved = executeDesktopAiGateway(ACTION, call);
    await until(() => cards().length === 1);
    const [first] = cards();
    if (!first) throw new Error('no card');
    expect(first.details).toMatchObject({
      toolName: 'settings.ai_gateway.update',
    });

    advanceApprovalAuthorityRevision();
    await flush();
    await expect(
      resolveApproval(
        first.requestId,
        { behavior: 'allow', scope: 'once' },
        responder,
        IDENTITY,
        first.policyRevision,
      ),
    ).resolves.toBe(false);
    expect(mockWrite).not.toHaveBeenCalled();

    await until(() => cards().length >= 2);
    const latest = cards().at(-1);
    expect(latest?.requestId).toBe(first.requestId);
    expect(latest?.policyRevision ?? -1).toBeGreaterThan(
      first.policyRevision ?? -1,
    );
    await expect(
      resolveApproval(
        first.requestId,
        { behavior: 'allow', scope: 'once' },
        responder,
        IDENTITY,
        latest?.policyRevision,
      ),
    ).resolves.toBe(true);
    await expect(saved).resolves.toEqual({
      status: 'updated',
      organizationId: PERSONAL_ORG,
    });
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });
});

describe('one of several AI gateways (CAN-10012)', () => {
  it("names the gateway in its approval and writes only that gateway's update", async () => {
    setDesktopChatWaitPresence({
      getMainWindow: () => settingsWindow,
      remoteControllerAttached: () => false,
    });
    const saved = executeDesktopAiGateway(
      {
        type: 'settings.ai_gateway.update',
        scope: { kind: 'personal', expectedOrganizationId: PERSONAL_ORG },
        gatewayId: BOB_GATEWAY,
        expectedRevision: 'rev-bob',
        patch: { enabled: false },
      },
      call,
    );
    await until(() => cards().length === 1);
    const [card] = cards();
    if (!card) throw new Error('no card');
    expect(card.details).toMatchObject({
      toolName: 'settings.ai_gateway.update',
      inputSummary:
        'Save IBM Bob (bob.example.test) with 1 models; turn it off?',
    });
    expect(mockWrite).not.toHaveBeenCalled();
    await expect(
      resolveApproval(
        card.requestId,
        { behavior: 'allow', scope: 'once' },
        responder,
        IDENTITY,
        card.policyRevision,
      ),
    ).resolves.toBe(true);
    await expect(saved).resolves.toEqual({
      status: 'updated',
      organizationId: PERSONAL_ORG,
      gatewayId: BOB_GATEWAY,
    });
    expect(mockWrite.mock.calls).toEqual([
      [
        {
          accountId: 'account-1',
          operation: 'account.settings.ai-gateways.update',
          input: {
            expectedOrganizationId: PERSONAL_ORG,
            gatewayId: BOB_GATEWAY,
            expectedRevision: 'rev-bob',
            enabled: false,
          },
        },
      ],
    ]);
  });
});
