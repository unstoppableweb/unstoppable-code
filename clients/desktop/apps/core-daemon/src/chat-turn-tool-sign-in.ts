import { randomUUID } from 'node:crypto';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import { CORE_CHAT_TURN_RUN_KIND } from '@canopy/core-runtime/node/agent/turns';
import {
  CANOPY_AUTH_FAILURE_EVENT_TYPE,
  readAuthDependencyFailures,
  readToolSignInWait,
  selectRecoverableAuthFailures,
  TOOL_SIGN_IN_WAIT_MS,
  toolSignInStopId,
  toolSignInWaitId,
  type AuthDependencyFailure,
  type CanopyAuthFailureEventData,
  type ToolSignInResume,
  type ToolSignInWait,
} from '@canopy/protocol/auth-recovery';
import {
  chatTurnBillingChoice,
  type CanopyCallerDescriptor,
  type WorkerAgentTurnEvent,
  type WorkerAgentTurnMcpServer,
} from '@canopy/protocol/canopy-core';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import type { DaemonChatTurnResumeLauncher } from './chat-host-live-turns';
import {
  DAEMON_CHAT_RECONCILE_RUN_LIMIT,
  latestRootMessageId,
} from './chat-host-reconcile';
import type {
  DaemonChatTurnAttemptKey,
  DaemonChatTurnAttempts,
} from './chat-turn-launch';
import type { DaemonTurnCredentialGrant } from './chat-turn-credentials';
import type { SignedInAccountReader } from './chat-turn-expected-account';
import type { PinnedConnection } from './chat-turn-pinned-connection';
import { chatTurnStartedByPerson, chatTurnStarter } from './chat-turn-starter';
import {
  createToolSignInMcpRefusals,
  createToolSignInWatch,
  type GitHubRefusal,
  type ToolSignInMcpRefusal,
  type ToolSignInNeed,
} from './chat-turn-tool-sign-in-watch';

type Scope = DaemonChatTurnAttemptKey['scope'];
type Chat = Scope & { readonly chatId: string };
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type ChatTab = ChatState['tabsFile']['tabs'][number];

export interface DaemonToolSignInRun {
  readonly key: DaemonChatTurnAttemptKey;
  readonly attemptRef: string;
  readonly turnRunId: string;
  readonly provider: string;
  readonly write: (failure: CanopyAuthFailureEventData) => Promise<void>;
}

export interface DaemonToolSignInPayer {
  readonly displayed: 'subscription' | 'account_proxy';
  pinned(startedOn: string | undefined): Promise<PinnedConnection | undefined>;
}

export function toolSignInPayerOf(
  grant: DaemonTurnCredentialGrant | undefined,
  provider: string,
  signedInAccount: SignedInAccountReader,
): DaemonToolSignInPayer | undefined {
  if (!grant || (provider !== 'claude' && provider !== 'codex'))
    return undefined;
  const { binding, accountProxyConnectionId: connection } = grant;
  if (binding.route === 'native')
    return {
      displayed: 'subscription',
      pinned: async (startedOn) => {
        if (startedOn === undefined) return undefined;
        const now = await signedInAccount(provider);
        return now === startedOn ? { expectedAccount: startedOn } : undefined;
      },
    };
  return binding.route === 'accountProxy' &&
    provider === 'claude' &&
    connection !== undefined
    ? {
        displayed: 'account_proxy',
        pinned: () =>
          Promise.resolve({ requiredAccountProxyConnectionId: connection }),
      }
    : undefined;
}

export interface DaemonToolSignInHost {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly attempts: Pick<DaemonChatTurnAttempts, 'stopQueued'>;
  readonly launchResume: DaemonChatTurnResumeLauncher;
  readonly operations: Pick<OperationServicePort, 'list'>;
  readonly admit: <T>(scope: Scope, run: () => Promise<T>) => Promise<T>;
  readonly canStart: () => boolean;
}

export interface DaemonToolSignInsOptions {
  readonly caller: CanopyCallerDescriptor;
  readonly servers: (turnRunId: string) => readonly WorkerAgentTurnMcpServer[];
  readonly payer: (
    turnRunId: string,
    provider: string,
  ) => DaemonToolSignInPayer | undefined;
  readonly recordedAccount: (provider: string) => string | undefined;
  readonly mcpSignedIn: (
    serverId: string,
    configId: string,
  ) => Promise<boolean>;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
}

export interface DaemonToolSignIns {
  follow(run: DaemonToolSignInRun): (event: WorkerAgentTurnEvent) => void;
  mcpRefused(refusal: ToolSignInMcpRefusal): void;
  gitHubRefused(chat: Chat, messageId: string, refusal: GitHubRefusal): void;
  signedIn(): Promise<void>;
  bind(host: DaemonToolSignInHost): () => void;
  recover(): Promise<void>;
  idle(): Promise<void>;
}

const chatKey = ({ projectId, worktreeId, chatId }: Chat): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

const SAVE_AGAIN_MS = [200, 1_000, 4_000];

const neverRan = ({ state, claim }: ChatTurnLaunchAttemptRecord): boolean =>
  state === 'rejected' ||
  state === 'accept_failed' ||
  (state === 'admitted' && claim === undefined);

export interface OpenToolSignInWait {
  readonly wait: ToolSignInWait;
  readonly record: ChatTurnLaunchAttemptRecord;
}

export function openToolSignInWait(
  records: readonly ChatTurnLaunchAttemptRecord[],
  chatId: string,
): OpenToolSignInWait | undefined {
  let open: OpenToolSignInWait | undefined;
  for (const record of records) {
    if (record.chatId !== chatId || record.wake) continue;
    const wait = readToolSignInWait(record.stopRequestId);
    if (
      wait &&
      record.state === 'ended' &&
      record.outcome === 'cancelled' &&
      (!open || record.admissionGeneration > open.record.admissionGeneration)
    )
      open = { wait, record };
  }
  return open &&
    records.every(
      (each) =>
        each.chatId !== chatId ||
        each.messageId !== open.record.messageId ||
        each.wake !== undefined ||
        each.admissionGeneration <= open.record.admissionGeneration ||
        neverRan(each),
    )
    ? open
    : undefined;
}

function failuresAfter(
  messages: ChatTab['messages'],
  messageId: string,
): AuthDependencyFailure[] {
  const start = messages.findIndex(({ id }) => id === messageId);
  if (start < 0) return [];
  return messages.slice(start + 1).flatMap(({ blocks }) =>
    blocks.flatMap((block) => {
      if (block.type !== 'tool_result') return [];
      const [failure, ...failures] = readAuthDependencyFailures(block).failures;
      return failure
        ? selectRecoverableAuthFailures({
            type: CANOPY_AUTH_FAILURE_EVENT_TYPE,
            failure,
            failures,
          })
        : [];
    }),
  );
}

export function createDaemonToolSignIns(
  options: DaemonToolSignInsOptions,
): DaemonToolSignIns {
  const now = options.now ?? Date.now;
  const report = (error: unknown, context: string): void =>
    options.onError?.(error, `tool-sign-in:${context}`);
  const refusals = createToolSignInMcpRefusals(now);
  const watches = new Map<
    string,
    { readonly messageId: string; refused(refusal: GitHubRefusal): void }
  >();
  const waiting = new Map<string, Chat>();
  const resuming = new Set<string>();
  const working = new Set<Promise<unknown>>();
  let host: DaemonToolSignInHost | undefined;

  const track = <T>(work: Promise<T>): Promise<T> => {
    working.add(work);
    const done = (): void => void working.delete(work);
    work.then(done, done);
    return work;
  };

  const readChat = async (
    { getRepository }: DaemonToolSignInHost,
    chat: Chat,
    messageId?: string,
  ): Promise<
    | {
        readonly tab: ChatTab;
        readonly state: ChatState;
        readonly records: readonly ChatTurnLaunchAttemptRecord[];
      }
    | undefined
  > => {
    const repository = getRepository();
    if (!repository) return undefined;
    const scope = { projectId: chat.projectId, worktreeId: chat.worktreeId };
    const { records } = new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(scope),
      0,
    ).toLedger();
    const anchor =
      messageId ?? openToolSignInWait(records, chat.chatId)?.record.messageId;
    const state = await repository.getState(scope, {
      chatIds: [chat.chatId],
      ...(anchor !== undefined && { messageAnchor: { messageId: anchor } }),
    });
    const tab = state.tabsFile.tabs.find(({ id }) => id === chat.chatId);
    return tab && tab.kind !== 'file' ? { tab, state, records } : undefined;
  };

  const resumeFor = (
    tab: ChatTab,
    records: readonly ChatTurnLaunchAttemptRecord[],
    { key, attemptRef }: DaemonToolSignInRun,
    need: ToolSignInNeed,
  ): ToolSignInResume | undefined => {
    const attempt = records.find((record) => record.attemptRef === attemptRef);
    if (
      !attempt ||
      attempt.agentSend ||
      attempt.agentSent ||
      attempt.scoped ||
      attempt.remoteBridge ||
      chatTurnStarter(tab, key.messageId) !== 'ordinary'
    )
      return undefined;
    if (!chatTurnStartedByPerson(tab, key.messageId, attempt))
      return 'background';
    return need.repeatsNothing && !attempt.pairedSender && !attempt.voiceHandoff
      ? 'automatic'
      : 'person';
  };

  const saveWait = async (
    { getRepository }: DaemonToolSignInHost,
    { key, attemptRef }: DaemonToolSignInRun,
    wait: ToolSignInWait,
    pinned: PinnedConnection | undefined,
  ): Promise<boolean> => {
    let saved = false;
    await getRepository()?.transactWith(
      key.scope,
      (_current, _revision, { turnLaunchAttempts }) => {
        const record = turnLaunchAttempts?.find(attemptRef);
        saved =
          record?.state === 'ended' &&
          record.outcome === 'cancelled' &&
          record.stopRequestId === toolSignInStopId(attemptRef) &&
          turnLaunchAttempts?.forMessage(key.chatId, key.messageId)
            ?.attemptRef === attemptRef;
        if (saved && record)
          turnLaunchAttempts?.put({
            ...record,
            ...pinned,
            stopRequestId: toolSignInWaitId(wait, attemptRef),
          });
        return [];
      },
      { source: 'automation', chatIds: [key.chatId] },
    );
    return saved;
  };

  const pause = async (
    bound: DaemonToolSignInHost,
    run: DaemonToolSignInRun,
    need: ToolSignInNeed,
    startedOn: string | undefined,
  ): Promise<void> => {
    const { key, attemptRef, turnRunId, provider } = run;
    const chat: Chat = { ...key.scope, chatId: key.chatId };
    const recoverable = need.events.flatMap((event) =>
      selectRecoverableAuthFailures(event),
    );
    if (recoverable.length === 0) return;
    const read = await readChat(bound, chat, key.messageId);
    const wanted = read && resumeFor(read.tab, read.records, run, need);
    if (!wanted) return;
    const payer = options.payer(turnRunId, provider);
    if (!payer) return;
    for (const event of need.events) await run.write(event);
    const outcome = await bound.attempts.stopQueued(
      key,
      toolSignInStopId(attemptRef),
      { attemptRef },
    );
    if (outcome !== 'stopped') return;
    const stoppedAt = now();
    const pinned =
      wanted === 'automatic'
        ? await payer.pinned(startedOn).catch(() => undefined)
        : undefined;
    const wait: ToolSignInWait = {
      resume: wanted === 'automatic' && !pinned ? 'person' : wanted,
      stoppedAt,
    };
    const save = (): Promise<boolean> =>
      bound.admit(key.scope, () => saveWait(bound, run, wait, pinned));
    let saved = await save();
    for (const delay of SAVE_AGAIN_MS) {
      if (saved || host !== bound) break;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay).unref?.();
      });
      saved = await save();
    }
    if (!saved || wait.resume !== 'automatic') return;
    waiting.set(chatKey(chat), chat);
    await check(chat);
  };

  const answered = async (
    failures: readonly AuthDependencyFailure[],
  ): Promise<boolean> => {
    for (const { recovery } of failures)
      if (
        recovery.kind !== 'mcp_oauth' ||
        !(await options.mcpSignedIn(recovery.serverId, recovery.configId))
      )
        return false;
    return failures.length > 0;
  };

  const check = async (chat: Chat): Promise<void> => {
    const bound = host;
    const id = chatKey(chat);
    if (!bound?.canStart() || resuming.has(id)) return;
    resuming.add(id);
    try {
      const read = await readChat(bound, chat);
      const open = read && openToolSignInWait(read.records, chat.chatId);
      const messageId = open?.record.messageId;
      if (
        !read ||
        !open ||
        messageId === undefined ||
        open.wait.resume !== 'automatic' ||
        now() - open.wait.stoppedAt > TOOL_SIGN_IN_WAIT_MS ||
        latestRootMessageId(read.tab.messages) !== messageId ||
        read.tab.readOnly ||
        chatTurnStarter(read.tab, messageId) !== 'ordinary'
      ) {
        waiting.delete(id);
        return;
      }
      const runtime = read.state.runtimeByChatId[chat.chatId];
      const choice = chatTurnBillingChoice(read.tab, now());
      if (
        !choice ||
        runtime?.activeTurn ||
        runtime?.turn?.current ||
        runtime?.queuedMessages?.length
      )
        return;
      const failures = failuresAfter(read.tab.messages, messageId);
      if (!(await answered(failures))) return;
      if (host !== bound) return;
      const { record } = open;
      const scope = { projectId: chat.projectId, worktreeId: chat.worktreeId };
      const attemptId = `tool-sign-in-${record.attemptRef}`;
      const resumed = await bound.admit(scope, () =>
        bound.launchResume({
          scope,
          chatId: chat.chatId,
          userMessageId: messageId,
          attemptId,
          isCurrent: () => host === bound,
          billing: {
            from: 'composer',
            displayed:
              record.requiredAccountProxyConnectionId === undefined
                ? 'subscription'
                : 'account_proxy',
            choice,
          },
          context: resumeContext(attemptId),
        }),
      );
      if (resumed) waiting.delete(id);
    } catch (error) {
      report(error, 'resume');
    } finally {
      resuming.delete(id);
    }
  };

  const resumeContext = (attemptId: string): CanopyHandlerContext => ({
    caller: options.caller,
    requestId: randomUUID(),
    signal: new AbortController().signal,
    metadata: { idempotencyKey: attemptId },
  });

  const checkAll = async (): Promise<void> => {
    await Promise.all([...waiting.values()].map((chat) => check(chat)));
  };

  return {
    follow: (run) => {
      const { key, provider, turnRunId } = run;
      const chat: Chat = { ...key.scope, chatId: key.chatId };
      const id = chatKey(chat);
      const startedOn = options.recordedAccount(provider);
      const watch = createToolSignInWatch({
        refusals,
        servers: () => options.servers(turnRunId),
        now,
      });
      const held = {
        messageId: key.messageId,
        refused: (refusal: GitHubRefusal): void => watch.gitHubRefused(refusal),
      };
      watches.set(id, held);
      let paused = false;
      return (event) => {
        if (event.kind === 'terminal' || paused) {
          if (watches.get(id) === held) watches.delete(id);
          return;
        }
        if (event.kind !== 'transcript' || event.turnRunId !== turnRunId)
          return;
        const { notes, need } = watch.observe(
          provider === 'codex'
            ? { type: 'codex', event: event.payload }
            : event.payload,
        );
        if (notes.length > 0)
          void track(
            (async (): Promise<void> => {
              for (const note of notes) await run.write(note);
            })().catch((error: unknown) => report(error, 'note')),
          );
        const bound = host;
        if (!need || !bound) return;
        paused = true;
        void track(
          need()
            .then((found) => pause(bound, run, found, startedOn))
            .catch((error: unknown) => report(error, 'pause')),
        );
      };
    },
    mcpRefused: (refusal) => refusals.note(refusal),
    gitHubRefused: (chat, messageId, refusal) => {
      const watch = watches.get(chatKey(chat));
      if (watch?.messageId === messageId) watch.refused(refusal);
    },
    signedIn: () => track(checkAll()),
    bind: (next) => {
      host = next;
      return () => {
        if (host === next) host = undefined;
      };
    },
    recover: () =>
      track(
        (async (): Promise<void> => {
          const bound = host;
          const repository = bound?.getRepository();
          if (!bound || !repository) return;
          const { items } = await bound.operations.list({
            kinds: [CORE_CHAT_TURN_RUN_KIND],
            limit: DAEMON_CHAT_RECONCILE_RUN_LIMIT,
          });
          const scopes = new Map<string, Scope>();
          for (const { scope } of items)
            if (scope?.workspaceId !== undefined && scope.worktreeId)
              scopes.set(
                JSON.stringify([scope.workspaceId, scope.worktreeId]),
                {
                  projectId: scope.workspaceId,
                  worktreeId: scope.worktreeId,
                },
              );
          for (const scope of scopes.values())
            try {
              const { records } = new ChatTurnLaunchAttemptsView(
                await repository.getTurnLaunchAttempts(scope),
                0,
              ).toLedger();
              for (const chatId of new Set(records.map((each) => each.chatId)))
                if (
                  openToolSignInWait(records, chatId)?.wait.resume ===
                  'automatic'
                ) {
                  const chat = { ...scope, chatId };
                  waiting.set(chatKey(chat), chat);
                }
            } catch (error) {
              report(error, 'recover');
            }
          await checkAll();
        })().catch((error: unknown) => report(error, 'recover')),
      ),
    idle: async () => {
      while (working.size > 0) await Promise.allSettled([...working]);
    },
  };
}
