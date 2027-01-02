import {
  costScopeKey,
  type CostChatRequest,
  type CostChatView,
  type CostPipelineRunRequest,
  type CostRefreshReceipt,
  type CostRefreshRequest,
  type CostScopeRef,
  type CostScopeRequest,
  type CostScopeView,
  type PipelineRunCostView,
} from '@canopy/protocol/cost-view';
import {
  chatViewNamesProxyAccounts,
  labelChatView,
  labelPipelineRunView,
  labelScopeView,
  pipelineRunViewNamesProxyAccounts,
  scopeViewNamesProxyAccounts,
} from '@canopy/desktop-shared/lib/cost-read/proxy-account-labels';
import { emitCostUpdated, isCostScopeWatched } from './events';
import {
  createDaemonCostService,
  type CostReadRouteHost,
  type RunningChats,
} from '../lib/daemon-cost-read-route';
import { logMainProcessWarn } from '../lib/main-process-logging';

export interface CostService {
  getScope(request: CostScopeRequest): Promise<CostScopeView>;
  getChat(request: CostChatRequest): Promise<CostChatView>;
  getPipelineRun(request: CostPipelineRunRequest): Promise<PipelineRunCostView>;
  refresh(request: CostRefreshRequest): Promise<CostRefreshReceipt>;
}

const RUNTIME_RUNNING = new Set<string>([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

const RUNNING_READ_TIMEOUT_MS = 5_000;

const RUNNING_WAIT_TIMEOUT_MS = 2 * RUNNING_READ_TIMEOUT_MS;

const RUNNING_RECHECK_GAPS_MS: readonly number[] = [10_000, 30_000];
const RUNNING_RECHECK_LAST_GAP_MS = 60_000;

type EntryScope = Extract<CostScopeRef, { readonly kind: 'entry' }>;
type ChatRuntimes = Readonly<
  Record<string, { readonly status: string } | undefined>
>;

async function answeredInTime<T>(
  read: Promise<T>,
  limitMs: number,
  abandon?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('The running chats were not read in time.'));
          abandon?.();
        }, limitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

interface SharedRead {
  readonly answer: Promise<ChatRuntimes>;
  next?: Promise<ChatRuntimes>;
}
const sharedReads = new Map<string, SharedRead>();

function startSharedRead(scope: EntryScope): Promise<ChatRuntimes> {
  const key = costScopeKey(scope);
  const abandoned = new AbortController();
  const read: SharedRead = {
    answer: answeredInTime(
      import('../services/session-chat-scope-reads').then(
        ({ readDaemonChatRuntimes }) =>
          readDaemonChatRuntimes(
            scope.projectId,
            scope.worktreeId,
            abandoned.signal,
          ),
      ),
      RUNNING_READ_TIMEOUT_MS,
      () => abandoned.abort(),
    ),
  };
  sharedReads.set(key, read);
  const settled = (): void => {
    if (!read.next) sharedReads.delete(key);
  };
  void read.answer.then(settled, settled);
  return read.answer;
}

function shareRead(scope: EntryScope): Promise<ChatRuntimes> {
  const running = sharedReads.get(costScopeKey(scope));
  if (!running) return startSharedRead(scope);
  const start = (): Promise<ChatRuntimes> => startSharedRead(scope);
  running.next ??= running.answer.then(start, start);
  return running.next;
}

async function readDaemonRuntimes(scope: EntryScope): Promise<ChatRuntimes> {
  const { assertWorkflowChatScopeAccess } =
    await import('../pipeline-editor/workflow-scope-access');
  await assertWorkflowChatScopeAccess(scope.projectId, scope.worktreeId);
  const runtimes = await shareRead(scope);
  await assertWorkflowChatScopeAccess(scope.projectId, scope.worktreeId);
  return runtimes;
}

interface Recheck {
  readonly timer: ReturnType<typeof setTimeout>;
  told: boolean;
  answered: boolean;
}
const rechecks = new Map<string, Recheck>();

function recheckAfter(scope: EntryScope, round: number): void {
  const key = costScopeKey(scope);
  const recheck: Recheck = {
    told: round > 0,
    answered: false,
    timer: setTimeout(() => {
      rechecks.delete(key);
      if (!isCostScopeWatched(scope)) return;
      if (!recheck.answered) recheckAfter(scope, round + 1);
      emitCostUpdated({ scopes: [scope], revision: 0 });
    }, RUNNING_RECHECK_GAPS_MS[round] ?? RUNNING_RECHECK_LAST_GAP_MS),
  };
  recheck.timer.unref();
  rechecks.set(key, recheck);
}

function noteRunningUnknown(scope: EntryScope): void {
  const recheck = rechecks.get(costScopeKey(scope));
  if (recheck === undefined) {
    recheckAfter(scope, 0);
    return;
  }
  recheck.told = false;
  recheck.answered = false;
}

function noteRunningKnown(scope: EntryScope): void {
  const key = costScopeKey(scope);
  const recheck = rechecks.get(key);
  if (recheck === undefined) return;
  recheck.answered = true;
  if (!recheck.told) return;
  clearTimeout(recheck.timer);
  rechecks.delete(key);
}

function runningIn(runtimes: ChatRuntimes): RunningChats {
  return new Map(
    Object.entries(runtimes).flatMap(([chatId, runtime]) =>
      RUNTIME_RUNNING.has(runtime?.status ?? 'idle')
        ? [[chatId, true] as const]
        : [],
    ),
  );
}

async function proxyAccountLabels(): Promise<ReadonlyMap<string, string>> {
  try {
    const { getAccountProxyAccountLabels } =
      await import('../account-proxy/service');
    return getAccountProxyAccountLabels();
  } catch {
    return new Map();
  }
}

export function createDesktopCostReadRouteHost(): CostReadRouteHost {
  return {
    runningByChatId: async (scope: CostScopeRef): Promise<RunningChats> => {
      if (scope.kind !== 'entry') return new Map();
      try {
        const runtimes = await answeredInTime(
          readDaemonRuntimes(scope),
          RUNNING_WAIT_TIMEOUT_MS,
        );
        noteRunningKnown(scope);
        return runningIn(runtimes);
      } catch (error) {
        logMainProcessWarn(
          '[cost] Counted open chats as running: core-daemon did not say',
          error,
        );
        noteRunningUnknown(scope);
        return 'unknown';
      }
    },
    labelScope: async (view: CostScopeView): Promise<CostScopeView> =>
      scopeViewNamesProxyAccounts(view)
        ? labelScopeView(view, await proxyAccountLabels())
        : view,
    labelChat: async (view: CostChatView): Promise<CostChatView> =>
      chatViewNamesProxyAccounts(view)
        ? labelChatView(view, await proxyAccountLabels())
        : view,
    labelPipelineRun: async (
      view: PipelineRunCostView,
    ): Promise<PipelineRunCostView> =>
      pipelineRunViewNamesProxyAccounts(view)
        ? labelPipelineRunView(view, await proxyAccountLabels())
        : view,
    flush: async (): Promise<void> => {
      const { getObservabilityService } = await import('../observability');
      await getObservabilityService().flush();
    },
  };
}

let desktopService: CostService | null = null;

export function getDesktopCostService(): CostService {
  desktopService ??= createDaemonCostService(createDesktopCostReadRouteHost);
  return desktopService;
}
