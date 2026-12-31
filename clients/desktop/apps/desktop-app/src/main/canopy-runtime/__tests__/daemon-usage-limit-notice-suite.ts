import {
  AI_CREDITS_USAGE_LIMIT_EVENT_TYPE,
  type UsageLimitedChatEntry,
  type UsageLimitedChatTarget,
} from '@canopy/desktop-shared/types';
import type { WorkerAgentSessionEvent } from '@canopy/protocol/canopy-core';
import { endMock } from './end-mock';

const TARGET = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
} as const;
const SCOPE = {
  workspaceId: TARGET.projectId,
  worktreeId: TARGET.worktreeId,
  chatId: TARGET.chatId,
  turnRunId: 'run-1',
} as const;
const EMAIL = 'person@example.test';
const DETECTED_AT = Date.parse('2026-12-20T01:01:00.000Z');
const ACCEPTED_AT = DETECTED_AT - 60_000;
const RESETS_AT = Date.parse('2026-12-22T05:00:00.000Z');
const later = (): number => Date.now() + 60_000;

interface StoredLimit {
  readonly provider: 'claude';
  readonly detectedAt: number;
  readonly dismissed: boolean;
}

interface Desktop {
  stored: StoredLimit | undefined;
  readonly records: UsageLimitedChatEntry[];
  readonly shown: unknown[];
  readonly clears: jest.Mock;
  commit(...changes: Record<string, unknown>[]): void;
  commitAt(atMs: number, ...changes: Record<string, unknown>[]): void;
  sessionEvent(event: WorkerAgentSessionEvent): Promise<void>;
}

const accepted = (id: string): Record<string, unknown> => ({
  type: 'tab.metadata_patched',
  tabId: TARGET.chatId,
  patch: { lastAcceptedUserMessageId: id },
});
const status = (value: string): Record<string, unknown> => ({
  type: 'runtime.patched',
  chatId: TARGET.chatId,
  runtime: { status: value, queuedMessageIds: [] },
});

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 100));

async function withDesktop(
  test: (desktop: Desktop) => Promise<void>,
  claudeFolder?: string,
): Promise<void> {
  const records: UsageLimitedChatEntry[] = [];
  const shown: unknown[] = [];
  const row = (): Record<string, unknown> => ({
    chatId: TARGET.chatId,
    title: 'Fix the build',
    kind: 'chat',
    createdAt: '2026-12-22T00:00:00.000Z',
    ...(desktop.stored && { usageLimit: desktop.stored }),
  });
  const snapshot = (): Record<string, unknown> => ({
    workspaceId: TARGET.projectId,
    worktreeId: TARGET.worktreeId,
    revision: 1,
    tabs: { activeTabId: TARGET.chatId, items: [row()] },
    archives: [],
    runtimeByChatId: {},
    queue: [],
  });
  const clears = jest.fn();
  const bindings: Record<string, () => object> = {
    '../../lib/window-send': () => ({
      ...jest.requireActual<object>('../../lib/window-send'),
      sendToAllWindows: (_channel: string, event: unknown): void =>
        void shown.push(event),
    }),
    '../../pipelines/config-paths': () => ({
      ...jest.requireActual<object>('../../pipelines/config-paths'),
      getEnhancedEnv: () => ({
        ...process.env,
        ...(claudeFolder !== undefined && {
          CLAUDE_CONFIG_DIR: claudeFolder,
        }),
      }),
    }),
    '../../lib/usage-limited-chats-registry': () => ({
      recordUsageLimitedChat: (entry: UsageLimitedChatEntry): Promise<void> => {
        records.push(entry);
        return Promise.resolve();
      },
      clearUsageLimitedChat: (
        target: UsageLimitedChatTarget,
        limits: { onlyIfDetectedBefore?: number; onlyIfDetectedAt?: number },
      ): Promise<void> => {
        clears(limits);
        const { onlyIfDetectedBefore: before, onlyIfDetectedAt: at } = limits;
        for (const entry of [...records])
          if (
            entry.chatId === target.chatId &&
            (at === undefined || entry.detectedAt === at) &&
            (before === undefined || entry.detectedAt < before)
          )
            records.splice(records.indexOf(entry), 1);
        return Promise.resolve();
      },
      readUsageLimitedChats: () => Promise.resolve([...records]),
    }),
    '../../lib/resolve-workspace-display-name': () => ({
      resolveWorkspaceRecordingSnapshot: () =>
        Promise.resolve({ name: 'Project', type: 'single-repo' }),
    }),
    '../../lib/chat-snapshot-reader': () => ({
      desktopChatReader: () => ({}),
      readChatSnapshot: () => Promise.resolve(snapshot()),
      readChatTabRow: () =>
        Promise.resolve({
          tabs: [{ id: TARGET.chatId, title: 'Fix the build' }],
        }),
    }),
    '../../auth/provider-auth-state': () => ({
      peekProviderAccountIdentity: () => ({
        providerAccountKey: 'key',
        accountEmail: EMAIL,
        planType: null,
      }),
    }),
  };
  let sequence = 0;
  let onFrame: ((frame: never) => void) | undefined;
  let write: Desktop['sessionEvent'] = () => Promise.resolve();
  const desktop: Desktop = {
    stored: undefined,
    records,
    shown,
    clears,
    commit: (...changes) => desktop.commitAt(ACCEPTED_AT, ...changes),
    commitAt: (atMs, ...changes) => {
      sequence += 1;
      onFrame?.({
        kind: 'item',
        cursor: { daemonEpoch: 'epoch', sequence },
        item: {
          schemaVersion: 1,
          eventId: `event-${sequence}`,
          occurredAt: new Date(atMs).toISOString(),
          projectId: TARGET.projectId,
          worktreeId: TARGET.worktreeId,
          baseRevision: sequence,
          revision: sequence + 1,
          changes,
        },
      } as never);
    },
    sessionEvent: (event) => write(event),
  };
  try {
    await jest.isolateModulesAsync(async () => {
      for (const [path, factory] of Object.entries(bindings))
        jest.doMock(path, factory);
      const sessionEvents = await import('../daemon-agent-session-events');
      const { limitIsOfAnotherLogin } =
        await import('../../agents/claude-limit-login');
      write = (event): Promise<void> =>
        sessionEvents.writeDaemonSessionEvent(
          event,
          Date.now(),
          (provider, workspaceId): Promise<boolean> =>
            Promise.resolve(limitIsOfAnotherLogin(provider, workspaceId)),
        );
      const { createChatEventsRoute } =
        await import('../daemon-chat-events-route');
      const close = await createChatEventsRoute({
        route: () => 'daemon',
        platform: () => 'linux',
        daemon: {
          open: (_params, open, attempt) => {
            attempt.markReached();
            onFrame = open.onFrame as typeof onFrame;
            return Promise.resolve({ close: () => undefined });
          },
        },
        queueRefresh: {
          read: () => Promise.resolve({ snapshots: [], unreadChatIds: [] }),
          send: () => undefined,
        },
        retryBanner: () => undefined,
      }).open(
        { scope: 'all' },
        {
          requestId: 'push',
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main-chat-push',
            authorityId: 'local-desktop',
            interfaceKind: 'desktop',
            grants: ['core.chat.read'],
          },
          metadata: {},
          signal: new AbortController().signal,
        },
        {
          emit: () => null,
          emitAt: (cursor) => cursor,
          end: () => undefined,
          endAt: () => undefined,
        },
        () => undefined,
      );
      try {
        await test(desktop);
      } finally {
        close();
      }
    });
  } finally {
    for (const path of Object.keys(bindings)) endMock(path);
  }
}

const retrySignal = (
  errorClass: 'provider_usage_limit',
): WorkerAgentSessionEvent => ({
  kind: 'transientRetry',
  scope: SCOPE,
  turnId: 'm-1',
  attempt: 1,
  retryAfterMs: null,
  verdict: 'blocked',
  errorClass,
});
const claudeLimit: WorkerAgentSessionEvent = {
  kind: 'usageLimited',
  scope: SCOPE,
  provider: 'claude',
  limit: 'unknown',
  resetAtMs: RESETS_AT,
};

export function registerDaemonUsageLimitNoticeSuite(): void {
  describe('CAN-9905 a usage limit in the chat itself, once core-daemon owns chats', () => {
    it("keeps the record while a watcher's message only waits, and clears it once that message's turn is accepted (CAN-9909)", async () => {
      await withDesktop(async (desktop) => {
        desktop.stored = {
          provider: 'claude',
          detectedAt: DETECTED_AT,
          dismissed: false,
        };
        desktop.commit(accepted('m-1'));
        await desktop.sessionEvent(retrySignal('provider_usage_limit'));
        await desktop.sessionEvent(claudeLimit);
        await settle();
        desktop.commitAt(later(), status('queued'));
        await settle();
        expect(desktop.records).toHaveLength(1);
        expect(desktop.clears).not.toHaveBeenCalled();

        desktop.commitAt(later(), accepted('watcher-delivery'));
        await until(() => desktop.records.length === 0);
      });
    });

    it.each([
      ['another Claude folder, without the account of the app', '/work/claude'],
      ['the usual one, with the account of the app', undefined],
    ])(
      'CAN-9909: shows a limit that a turn hit, and records it for %s',
      async (_where, folder) => {
        await withDesktop(async (desktop) => {
          desktop.commit(accepted('m-1'));
          await desktop.sessionEvent(retrySignal('provider_usage_limit'));
          await desktop.sessionEvent(claudeLimit);
          await until(() => desktop.records.length === 1);
          expect(desktop.records[0]?.usageResumeAccountEmail).toBe(
            folder === undefined ? EMAIL : undefined,
          );
          expect(JSON.stringify(desktop.shown)).toContain(
            AI_CREDITS_USAGE_LIMIT_EVENT_TYPE,
          );
        }, folder);
      },
    );
  });
}
