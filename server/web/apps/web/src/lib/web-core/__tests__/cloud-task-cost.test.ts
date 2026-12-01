// A cloud task's cost on the web core (CAN-6180): each priced Core message's
// ledger row carries its token counts, and `core.cost.scope.get` and
// `core.cost.chat.get` sum a task's rows into the shared cost view.

const debits: { usageRequestId: string; metadata: Record<string, unknown> }[] =
  [];
jest.mock('@/lib/prisma', () => ({
  prisma: {
    cloudChat: {
      findUnique: async () => ({
        id: 1,
        lifecycleRevision: 1,
        externalId: 'chat-a',
        coreAgentSessionId: 'session-a',
        billedThroughCoreMessageId: null,
        usageSettledAt: null,
        archivedAt: null,
        workspace: {
          id: 1,
          lifecycleRevision: 1,
          externalId: 'project-1',
          archivedAt: null,
          ownerOrganization: null,
          account: { userId: 7, coreContextAccountId: 'core-account' },
        },
      }),
      updateMany: async () => ({ count: 1 }),
    },
  },
}));
jest.mock('@/lib/auth', () => ({}));
jest.mock('@/lib/agentic-core/core-facade', () => ({
  CoreApiError: class extends Error {},
  getCoreFacade: () => ({
    listMessages: async () => [
      {
        id: 'message-1',
        role: 'ASSISTANT',
        text: 'Done.',
        cost: { kind: 'billable', costUsd: '0.30' },
        model: { id: 'claude-sonnet' },
        usage: {
          inputTokens: 1200,
          outputTokens: 300,
          cacheReadTokens: 800,
          cacheWriteTokens: 50,
          reasoningTokens: 20,
          contextTokens: 2050,
        },
        costBilledViaLlmProxy: false,
        createdAtMs: 1,
        artifacts: [],
      },
      {
        id: 'message-2',
        role: 'ASSISTANT',
        text: 'Earlier usage has no token counts.',
        cost: { kind: 'billable', costUsd: '0.15' },
        costBilledViaLlmProxy: false,
        createdAtMs: 2,
        artifacts: [],
      },
    ],
  }),
}));
jest.mock('@/lib/llm-proxy/billing-source', () => ({
  ...jest.requireActual('@/lib/llm-proxy/billing-source'),
  resolveScopedOrgPool: async () => ({ status: 'none' }),
}));
jest.mock('@/lib/billing/debit-with-org-fallback', () => ({
  DebitWithOrgFallbackError: class extends Error {},
  debitWithOrgFallback: async (request: {
    usageRequestId: string;
    metadata: Record<string, unknown>;
  }) => {
    debits.push(request);
    return { idempotent: false };
  },
}));

import { syncChatUsage } from '@/lib/cloud/cloud-billing';
import type { CloudWorkspaceSummary } from '@/lib/cloud/cloud-service';
import {
  isWebCoreOperation,
  webCoreGrants,
  webCoreManifestOperations,
} from '@/lib/web-core/manifest';
import { sweptDebitMetadata } from '@/lib/llm-proxy/pending-session-debits';
import { capturedDebitDetails } from '@/lib/llm-proxy/gateway-forward';
import type { BilledSource } from '@/lib/llm-proxy/billing-source';
import {
  getWebCoreCostChat,
  getWebCoreCostScope,
  toUsageRows,
  type CloudChatUsageRow,
  type DelegatedSession,
  type LedgerUsageRecord,
  type WebCoreCostReads,
} from '../cost';
import { webCoreTestSession } from './outcome';

const PROJECT = '00000000-0000-4000-8000-0000000000a1';
const TASK = '00000000-0000-4000-8000-0000000000b1';
const TAB = '00000000-0000-4000-8000-0000000000b2';
const OTHER_TASK = '00000000-0000-4000-8000-0000000000b3';

function chat(
  externalId: string,
  taskChatExternalId: string | null,
): CloudWorkspaceSummary['chats'][number] {
  return {
    externalId,
    title: `Chat ${externalId.slice(-2)}`,
    taskChatExternalId,
    modelDefinitionId: null,
    thinkingLevel: null,
    coreAgentSessionId: `session-${externalId.slice(-2)}`,
    createdAtMs: Date.UTC(2026, 10, 12),
  };
}

const sessionOf = (chatId: string): string => `session-${chatId.slice(-2)}`;

function usage(
  chatId: string,
  costUsd: number,
  minute: number,
  tokens: CloudChatUsageRow['tokens'] = {},
): CloudChatUsageRow {
  return {
    sessionId: sessionOf(chatId),
    costUsd,
    model: 'claude-sonnet',
    tokens,
    createdAt: new Date(Date.UTC(2026, 10, 12, 10, minute)),
  };
}

function reads(
  rows: readonly CloudChatUsageRow[],
  delegated: readonly DelegatedSession[] = [],
  earlier: readonly { chatId: string; sessionId: string }[] = [],
  // Before every fixture chat, so by default each chat's history is whole.
  stampingSince: Date | null | 'fails' = new Date(Date.UTC(2026, 10, 1)),
): WebCoreCostReads {
  const workspace: CloudWorkspaceSummary = {
    retainedChatCount: 0,
    deletionRetentionDays: 30,
    externalId: PROJECT,
    name: 'Notes',
    description: null,
    color: null,
    coreSandboxId: null,
    createdAtMs: 0,
    ownerOrganizationId: null,
    executionKind: 'COWORK',
    chats: [chat(TASK, null), chat(TAB, TASK), chat(OTHER_TASK, null)],
  };
  return {
    listWorkspaces: async () => [workspace],
    sessions: async (chats) =>
      new Map(
        chats.map((entry) => [entry.coreAgentSessionId, entry.externalId]),
      ),
    delegates: async (_projectId, parentSessionIds) =>
      delegated.filter((child) =>
        parentSessionIds.includes(child.parentSessionId),
      ),
    earlierSessions: async (chatIds) =>
      earlier.filter((link) => chatIds.includes(link.chatId)),
    stampingSince: async () => {
      if (stampingSince === 'fails') throw new Error('Ledger read failed.');
      return stampingSince;
    },
    usage: async (sessionIds) =>
      rows.filter((row) => sessionIds.includes(row.sessionId)),
  };
}

const scope = { kind: 'entry' as const, projectId: PROJECT, worktreeId: TASK };

describe('cloud task cost on the web core (CAN-6180)', () => {
  it('stamps each priced message with the token counts Core reported', async () => {
    await syncChatUsage('chat-a');
    expect(
      debits.map((debit) => ({
        usageRequestId: debit.usageRequestId,
        tokens: debit.metadata.tokens,
      })),
    ).toEqual([
      {
        usageRequestId: 'agentic-core:message-1',
        tokens: {
          input: 1200,
          output: 300,
          cacheRead: 800,
          cacheWrite: 50,
          reasoning: 20,
        },
      },
      { usageRequestId: 'agentic-core:message-2', tokens: undefined },
    ]);
  });

  it('serves core.cost.scope.get and core.cost.chat.get on the web core, to a signed-in user', () => {
    expect(isWebCoreOperation('core.cost.scope.get')).toBe(true);
    expect(isWebCoreOperation('core.cost.chat.get')).toBe(true);
    // The dispatcher refuses an operation whose grants the principal lacks,
    // and the manifest desktop reads lists it as unavailable.
    const available = webCoreManifestOperations(
      webCoreGrants('user:u-1'),
      new Set(),
      false,
    ).map((operation) => operation.name);
    expect(available).toEqual(
      expect.arrayContaining(['core.cost.scope.get', 'core.cost.chat.get']),
    );
    expect(webCoreGrants('guest:g-1').has('core.cost.read')).toBe(false);
  });

  it("sums a task's chats, and only its own, as AI Credits chat work Core priced", async () => {
    const view = await getWebCoreCostScope(
      webCoreTestSession(7),
      { scope },
      reads([
        usage(TASK, 0.3, 1, { input: 1000, output: 200, cacheRead: 500 }),
        usage(TAB, 0.15, 2, { input: 10, output: 5, reasoning: 3 }),
        usage(TASK, 0.45, 3),
        usage(OTHER_TASK, 9, 4),
      ]),
    );
    expect(view.totals.usd).toBeCloseTo(0.9);
    expect(view.totals.byBilling.ai_credits).toBeCloseTo(0.9);
    expect(view.totals.bySource.chat).toBeCloseTo(0.9);
    expect(view.totals.tokens).toEqual({
      input: 1010,
      output: 205,
      cacheReadInputTokens: 500,
      cacheCreationInputTokens: 0,
      reasoningOutputTokens: 3,
    });
    expect(view.totals.hasEstimate).toBe(false);
    expect(
      view.chats.map((row) => [row.chatId, row.turnCount, row.totals.usd]),
    ).toEqual([
      [TASK, 2, expect.closeTo(0.75)],
      [TAB, 1, expect.closeTo(0.15)],
    ]);
    expect(view.updatedAt).toBe('2026-11-12T10:03:00.000Z');
    expect(view.pipelineRuns).toEqual([]);
  });

  it('counts the delegated child chats a task chat started, at every level, for that chat', async () => {
    const child = (sessionId: string, minute: number, costUsd: number) => ({
      ...usage(TASK, costUsd, minute),
      sessionId,
    });
    const view = await getWebCoreCostScope(
      webCoreTestSession(7),
      { scope },
      reads(
        [
          usage(TASK, 0.1, 1),
          child('session-child', 2, 0.8),
          child('session-grandchild', 3, 0.05),
          child('session-foreign-child', 4, 5),
        ],
        [
          {
            chatId: 'chat-child',
            sessionId: 'session-child',
            parentSessionId: sessionOf(TASK),
          },
          {
            chatId: 'chat-grandchild',
            sessionId: 'session-grandchild',
            parentSessionId: 'session-child',
          },
          {
            chatId: 'chat-foreign-child',
            sessionId: 'session-foreign-child',
            parentSessionId: sessionOf(OTHER_TASK),
          },
        ],
      ),
    );
    expect(view.totals.usd).toBeCloseTo(0.95);
    expect(
      view.chats.map((row) => [row.chatId, row.turnCount, row.totals.usd]),
    ).toEqual([[TASK, 3, expect.closeTo(0.95)]]);
    const chatView = await getWebCoreCostChat(
      webCoreTestSession(7),
      { scope, chatId: TASK, detail: 'summary' },
      reads(
        [usage(TASK, 0.1, 1), child('session-child', 2, 0.8)],
        [
          {
            chatId: 'chat-child',
            sessionId: 'session-child',
            parentSessionId: sessionOf(TASK),
          },
        ],
      ),
    );
    expect(chatView).toMatchObject({
      kind: 'summary',
      chat: { totals: { usd: expect.closeTo(0.9) } },
    });
  });

  it("counts a continued delegate's earlier sessions for the chat that started it", async () => {
    const view = await getWebCoreCostScope(
      webCoreTestSession(7),
      { scope },
      reads(
        [
          usage(TASK, 0.1, 1),
          { ...usage(TASK, 0.8, 2), sessionId: 'session-child-before' },
          { ...usage(TASK, 0.2, 3), sessionId: 'session-child-now' },
        ],
        [
          {
            chatId: 'chat-child',
            sessionId: 'session-child-now',
            parentSessionId: sessionOf(TASK),
          },
        ],
        [{ chatId: 'chat-child', sessionId: 'session-child-before' }],
      ),
    );
    expect(view.totals.usd).toBeCloseTo(1.1);
  });

  // LLM proxy debits recorded their Core session from 03:23 on 13 Nov; the
  // fixture's chats were created on 12 Nov.
  const STAMPED_FROM = new Date(Date.UTC(2026, 10, 13, 3, 23));
  const stampedProxy = (
    chatId: string,
    costUsd: number,
    minute: number,
  ): CloudChatUsageRow => ({
    ...usage(chatId, costUsd, minute),
    proxy: true,
    createdAt: new Date(Date.UTC(2026, 10, 13, 4, minute)),
  });

  it("shows only the turns it can count, labelled from the first, when a task's chats predate session stamping (CAN-6668)", async () => {
    const counted = [
      usage(TASK, 0.5, 1),
      stampedProxy(TASK, 0.002, 10),
      stampedProxy(TASK, 0.0018, 20),
    ];
    const view = await getWebCoreCostScope(
      webCoreTestSession(7),
      { scope },
      reads(counted, [], [], STAMPED_FROM),
    );
    // The counted turns exactly; nothing estimated for the rest.
    expect(view.totals.usd).toBeCloseTo(0.5038, 10);
    expect(view.coverageStart).toBe('2026-11-13');
    // The tab chat shows nothing counted, from the day stamping began.
    expect(
      view.chats.map((row) => [
        row.chatId,
        row.totals.usd,
        row.coverageStart ?? null,
      ]),
    ).toEqual([
      [TASK, expect.closeTo(0.5038, 10), '2026-11-13'],
      [TAB, 0, '2026-11-13'],
    ]);
  });

  it('keeps the partial label on an older chat even when every turn it shows was stamped (CAN-6668)', async () => {
    // A Cowork key can't vouch for it: one re-minted after its retention
    // window counts only these turns.
    const view = await getWebCoreCostScope(
      webCoreTestSession(7),
      { scope },
      reads(
        [
          {
            ...stampedProxy(TASK, 0.2, 0),
            createdAt: new Date(Date.UTC(2026, 10, 14, 9, 0)),
          },
        ],
        [],
        [],
        STAMPED_FROM,
      ),
    );
    expect(view.totals.usd).toBeCloseTo(0.2, 10);
    expect(view.chats[0]).toMatchObject({
      chatId: TASK,
      coverageStart: '2026-11-14',
    });
  });

  it('reads a task whose chats started after session stamping as whole (CAN-6668)', async () => {
    const view = await getWebCoreCostScope(
      webCoreTestSession(7),
      { scope },
      reads([stampedProxy(TASK, 0.003, 1)]),
    );
    expect(view.totals.usd).toBeCloseTo(0.003, 10);
    expect(view.coverageStart).toBeUndefined();
    expect(view.chats.map((row) => row.coverageStart ?? null)).toEqual([null]);
  });

  it("labels a task's cost as partial when the stamping start can't be read or doesn't exist yet (CAN-6668)", async () => {
    for (const unknown of ['fails', null] as const) {
      const view = await getWebCoreCostScope(
        webCoreTestSession(7),
        { scope },
        reads([usage(TASK, 0.2, 1)], [], [], unknown),
      );
      expect(view.totals.usd).toBeCloseTo(0.2, 10);
      expect(view.coverageStart).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it("labels a chat's summary row the same way (CAN-6668)", async () => {
    const chatView = await getWebCoreCostChat(
      webCoreTestSession(7),
      { scope, chatId: TASK, detail: 'summary' },
      reads([stampedProxy(TASK, 0.002, 10)], [], [], STAMPED_FROM),
    );
    expect(chatView).toMatchObject({
      kind: 'summary',
      chat: { chatId: TASK, coverageStart: '2026-11-13' },
    });
  });

  it('answers a task the caller cannot read, or a tab chat, as not found', async () => {
    for (const refused of [
      { ...scope, projectId: '00000000-0000-4000-8000-0000000000a9' },
      { ...scope, worktreeId: TAB },
    ])
      await expect(
        getWebCoreCostScope(
          webCoreTestSession(7),
          { scope: refused },
          reads([usage(TAB, 0.15, 2)]),
        ),
      ).rejects.toMatchObject({ payload: { code: 'core.cost.notFound' } });
  });

  it("answers a chat's summary row, and refuses its breakdown for now", async () => {
    const chatView = await getWebCoreCostChat(
      webCoreTestSession(7),
      { scope, chatId: TAB, detail: 'summary' },
      reads([usage(TAB, 0.15, 2)]),
    );
    expect(chatView).toMatchObject({
      kind: 'summary',
      chat: { chatId: TAB, turnCount: 1 },
    });
    // An omitted detail means `full`, which is not served yet.
    for (const detail of ['full', undefined] as const)
      await expect(
        getWebCoreCostChat(
          webCoreTestSession(7),
          { scope, chatId: TAB, ...(detail ? { detail } : {}) },
          reads([]),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
    // The manifest declares exactly what it serves, so the desktop offers no
    // Session breakdown for a cloud chat (CAN-6941).
    expect(
      webCoreManifestOperations(
        webCoreGrants('user:u-1'),
        new Set(),
        false,
      ).find((operation) => operation.name === 'core.cost.chat.get')?.details,
    ).toEqual(['summary']);
  });

  it('counts a split personal and organization debit once', () => {
    const legs = (base: string, id: number): LedgerUsageRecord[] =>
      [':user', ':org:42'].map((suffix, index) => ({
        id: id + index,
        usage_request_id: `${base}${suffix}`,
        session_id: 'session-a',
        reason: 'cloud_chat_usage',
        metadata: { costUsd: 0.3, tokens: { input: 1200 } },
        created_at: new Date(Date.UTC(2026, 10, 12, 10, id)),
      }));
    const rows = toUsageRows([
      ...legs('agentic-core:message-1', 1),
      {
        id: 9,
        usage_request_id: 'agentic-core:message-2',
        session_id: 'session-a',
        reason: 'cloud_chat_usage',
        metadata: { costUsd: 0.15 },
        created_at: new Date(Date.UTC(2026, 10, 12, 10, 9)),
      },
    ]);
    expect(rows.map((row) => [row.costUsd, row.tokens.input])).toEqual([
      [0.3, 1200],
      [0.15, undefined],
    ]);
  });

  it('reads a Cowork harness turn the LLM proxy billed, by its Core session', () => {
    const [row] = toUsageRows([
      {
        id: 1,
        usage_request_id: 'proxy-request-1',
        session_id: 'session-a',
        reason: 'llm_proxy_usage',
        metadata: {
          gatewayCostUsd: 0.42,
          inputTokens: 900,
          outputTokens: 120,
          cacheReadInputTokens: 300,
          cacheCreationInputTokens: 10,
          modelVersion: 'claude-sonnet-4',
        },
        created_at: new Date(Date.UTC(2026, 10, 12, 10, 1)),
      },
    ]);
    expect(row).toMatchObject({
      sessionId: 'session-a',
      costUsd: 0.42,
      model: 'claude-sonnet-4',
      tokens: { input: 900, output: 120, cacheRead: 300, cacheWrite: 10 },
    });
  });

  it("counts a Core-priced message's cached input once", () => {
    const [row] = toUsageRows([
      {
        id: 3,
        usage_request_id: 'agentic-core:message-9',
        session_id: 'session-a',
        reason: 'cloud_chat_usage',
        metadata: {
          costUsd: 0.01,
          tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 },
        },
        created_at: new Date(Date.UTC(2026, 10, 12, 10, 3)),
      },
    ]);
    // Core's input includes the cache reads and writes, as the AI SDK's does.
    expect(row?.tokens).toMatchObject({
      input: 7,
      cacheRead: 2,
      cacheWrite: 1,
    });
  });

  it("counts a Responses turn's cached input once", () => {
    const [row] = toUsageRows([
      {
        id: 2,
        usage_request_id: 'proxy-request-2',
        session_id: 'session-a',
        reason: 'llm_proxy_usage',
        metadata: {
          wireApi: 'responses',
          gatewayCostUsd: 0.2,
          inputTokens: 1000,
          outputTokens: 100,
          cacheReadInputTokens: 800,
          modelVersion: 'gpt-5',
        },
        created_at: new Date(Date.UTC(2026, 10, 12, 10, 2)),
      },
    ]);
    // input_tokens includes the cached 800, so 200 are uncached.
    expect(row?.tokens).toMatchObject({ input: 200, cacheRead: 800 });
  });

  it('stamps a debit the sweep writes, recovered from a gateway generation, with its Core session', () => {
    const recovered = {
      wireApi: 'anthropic-messages',
      estimateBasis: 'admission-floor',
      gatewayCostUsd: 0.42,
      recoveredFromGatewayGeneration: true,
    };
    expect(sweptDebitMetadata(recovered, 'core-session-1')).toEqual({
      ...recovered,
      coreAgentSessionId: 'core-session-1',
      replayedFromPendingSessionDebit: true,
    });
    // A session the receipt already names is kept, and none is invented.
    expect(
      sweptDebitMetadata(
        { coreAgentSessionId: 'core-session-1' },
        'core-session-1',
      ),
    ).toMatchObject({ coreAgentSessionId: 'core-session-1' });
    expect(sweptDebitMetadata(recovered, null)).not.toHaveProperty(
      'coreAgentSessionId',
    );
  });

  it('stamps a proxy debit with the Core session it ran in', () => {
    const source: BilledSource = {
      userId: 7,
      email: 'person@example.com',
      isGuest: false,
      fundingOrganizationId: null,
      resolveModelLibraryAccess: async () => {
        throw new Error('not used');
      },
      session: {
        apiKeyId: 1,
        tokenHash: 'hash',
        coreSessionId: 'session-a',
        spentCredits: '0',
        ceilingCredits: null,
      },
    };
    const { metadata } = capturedDebitDetails(
      { gatewayCostUsd: 0.42 },
      'anthropic-messages',
      { claimedWorkOwner: null },
      source,
    );
    expect(metadata.coreAgentSessionId).toBe('session-a');
  });
});
