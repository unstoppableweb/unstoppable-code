import { UNRUN_MESSAGE } from '../../lib/unrun-message-refusal';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  TOOLS_ON_GAPS,
  type ToolsOnGap,
} from '@canopy/core-runtime/node/agent/tools-on-turns';
import {
  IPC_CHANNELS,
  type ChatCommand,
  type ChatCommandExecutionOptions,
  type ChatCoreMutation,
  type PersistedChatTab,
  type PersistedPendingQuestion,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_HOSTED_TURN_QUERY_DEFINITIONS,
  CORE_CHAT_PROVIDER_EVENT_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TURN_LAUNCH_INSTRUCTION_DEFINITIONS,
  CORE_INSTRUCTION_DEFINITIONS,
  CORE_QUERY_DEFINITIONS,
  composeCanopyOperationEnvelopes,
  type CanopyCallerDescriptor,
  type CoreChatTurnBillingSource,
} from '@canopy/protocol/canopy-core';
import { createDefaultEnvironmentConfig } from '@canopy/desktop-shared/lib/user-environment';
import type { DaemonChatPlanApprovals } from '../../../../../core-daemon/src/chat-plan-approvals';
import type { DaemonTurnModelDefault } from '../../../../../core-daemon/src/chat-turn-model-default';
import type { DaemonOutsideAgents } from '../../../../../core-daemon/src/outside-agent-turns';
import { createChatCommandEnvelope } from '../../../renderer/src/stores/chat/revisioned-commands';
import * as approvalRevisions from '../../agent-runs/turn-approval-revision';
import * as turnRuns from '../../agent-runs/turn-runs';
import * as ipcRegistration from '../../ipc/register';
import { registerWindowChatState } from '../../ipc/register-window-chat-state';
import * as worktreeResolution from '../../lib/resolve-worktree';
import * as storedSendSettings from '../../lib/stored-send-settings';
import * as environmentStore from '../../lib/user-environment-store';
import { resolveRemoteBridgeSender } from '../../remote-control/host/bridge-window';
import * as chatService from '../../services/chat-service';
import { checkVoicePairing } from '../../voice/voice-bridge';
import {
  createChatCommandDispatchOptions,
  dispatchTrustedChatCommand,
} from '../core-chat-command-adapter';
import { PICKED_ROUTE } from '../chat-send-route-facts';
import { forgetAnswersForTests } from '../daemon-async-question-answer';
import { respondDaemonChatQuestion } from '../daemon-chat-live-turns-route';
import { answerMainHostedInput } from '../daemon-chat-main-hosted-input-route';
import * as offerWire from '../daemon-chat-main-hosted-offer-wire';
import * as mainHostedPeer from '../daemon-chat-main-hosted-peer';
import {
  closeMainHostedTurn,
  resetMainHostedTurnsForTests,
  type MainHostedTurn,
} from '../daemon-chat-provider-event-route';
import { stopDaemonLaunchedTurn } from '../daemon-chat-send-launch';
import * as loginKind from '../daemon-login-kind';
import * as modelDefault from '../daemon-model-default';
import * as turnCapabilities from '../daemon-turn-capabilities';
import { remoteBridgeCaller } from '../desktop-ipc-caller';
import { createDesktopRuntime } from '../desktop-runtime';
import { setDesktopCanopyRuntime } from '../desktop-runtime-access';
import * as daemonAccess from '../electron-daemon-access';
import * as daemonOwner from '../electron-daemon-owner';
import {
  daemonForTests,
  eventually,
  openTestDaemon,
  pause,
  seedWorkspace,
  type DaemonChatRepository,
  type Harness,
  type TestDaemon,
} from './daemon-chat-after-commit-suite';

export interface Scope {
  readonly projectId: string;
  readonly worktreeId: string;
}
export const ORDINARY: Scope = {
  projectId: 'ws-async-answer',
  worktreeId: '00000000-0000-4000-8000-000000000235',
};
export const COWORK: Scope = {
  projectId: 'cowork-async-answer',
  worktreeId: 'home',
};
export const COWORK_FOLDER: Scope = {
  projectId: 'cowork-folder-answer',
  worktreeId: '00000000-0000-4000-8000-000000003166',
};
export const CHAT_ID = 'chat-async-answer';
export const WINDOW_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:42',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};
export const RESPOND = 'core.chat.question.respond';
export const LAUNCH = 'core.chat.turn.launch';
export const SETTINGS = 'core.chat.hostedTurnSettings.get';

export interface Setup {
  readonly tab?: Partial<PersistedChatTab>;
  readonly mainHosts?: true;
  readonly offers?: true;
  readonly codexMisses?: ToolsOnGap;
  readonly pickedForDaemon?: true;
  readonly payer?: CoreChatTurnBillingSource | 'unread';
  readonly offersServed?: false;
  readonly daemonRunsOnly?: 'claude and codex';
  readonly defaultAgent?: 'claude' | 'codex' | 'cursor' | 'unread';
  readonly defaultModel?: string;
  readonly prepare?: (dataRoot: string) => Promise<void>;
  readonly botPrompt?: () => { readonly refusal: string } | undefined;
  readonly pairedPlan?: {
    readonly paired: () => boolean;
    readonly fullWindow: () => boolean;
  };
  readonly planApprovals?: (dataRoot: string) => DaemonChatPlanApprovals;
  readonly deviceProjects?: () => readonly string[] | undefined;
  readonly deviceStartLimitMs?: number;
  readonly takesFiles?: true;
  readonly outsideAgents?: (
    getRepository: () => DaemonChatRepository | undefined,
  ) => DaemonOutsideAgents;
}

type Reply = (
  params: Record<string, unknown>,
  real: (params: unknown) => Promise<Record<string, unknown>>,
) => unknown;
type Definition = {
  readonly params: { parse(value: unknown): Record<string, unknown> };
  readonly result: { parse(value: unknown): unknown };
} & Parameters<typeof composeCanopyOperationEnvelopes>[1];
const DEFINITIONS = {
  ...CORE_QUERY_DEFINITIONS,
  ...CORE_INSTRUCTION_DEFINITIONS,
  ...CORE_CHAT_HOSTED_TURN_QUERY_DEFINITIONS,
  ...CORE_CHAT_PROVIDER_EVENT_INSTRUCTION_DEFINITIONS,
  ...CORE_CHAT_QUESTION_INSTRUCTION_DEFINITIONS,
  ...CORE_CHAT_TURN_LAUNCH_INSTRUCTION_DEFINITIONS,
} as unknown as Record<string, Definition | undefined>;

export const lostReply: Reply = async (params, real) => {
  await real(params);
  throw new Error('The connection closed.');
};
export const first =
  (act: () => unknown): Reply =>
  async (params, real) => {
    await act();
    return real(params);
  };

interface Press {
  readonly from?: { readonly id: number };
  readonly composerOwner?: number;
  readonly guards?: {
    readonly expectedRevision?: number;
    readonly expectedTabRevision?: number;
  };
}

export interface Window {
  readonly repository: DaemonChatRepository;
  readonly policyRevision: number;
  readonly sent: Array<{ messageId: string; text: string; by: string }>;
  readonly on: (operation: string, reply?: Reply, times?: number) => void;
  readonly params: (operation: string) => unknown[];
  readonly instruct: Harness['instruct'];
  readonly seed: (...mutations: ChatCoreMutation[]) => Promise<void>;
  readonly change: (patch: Record<string, unknown>) => Promise<void>;
  readonly press: (
    command: ChatCommand,
    commandId?: string,
    how?: Press,
  ) => Promise<string>;
  readonly pressAs: (
    command: ChatCommand,
    as: {
      readonly caller?: CanopyCallerDescriptor;
      readonly origin?: 'portal';
      readonly named?: Scope;
      readonly executionOptions?: ChatCommandExecutionOptions;
    },
  ) => Promise<unknown>;
  readonly openCards: () => Promise<string[]>;
  readonly messages: () => Promise<{ inChat: string[]; waiting: object[] }>;
  readonly attempt: (messageId: string) => Promise<object>;
  readonly openWait: (waitId: string) => Promise<void>;
  readonly notified: string[];
  readonly restartDaemon: () => Promise<number>;
  readonly daemon: {
    older: boolean;
    splitting: boolean;
    blocked: boolean;
    startFailure: string | undefined;
    beforePairingCheck: (() => void) | undefined;
  };
  readonly endDaemonTurn: (messageId: string) => void;
  readonly loop: {
    goneNext: boolean;
    readonly endTurns: () => Promise<void>;
  };
}

export const question = (
  requestId: string,
  extra: object = {},
  delivery: 'async' | null = 'async',
  card: object = {},
): ChatCoreMutation => ({
  type: 'pending_question.upserted',
  question: {
    requestId,
    chatId: CHAT_ID,
    ...(delivery && { delivery }),
    questions: [
      {
        id: '0',
        question: 'Which branch?',
        options: ['main', 'next'],
        multiSelect: false,
        allowOther: true,
        ...extra,
      },
    ],
    ...card,
  },
});
const chatTab = (tab: Partial<PersistedChatTab> = {}): ChatCoreMutation => ({
  type: 'tab.created',
  tab: {
    id: CHAT_ID,
    title: 'Async question',
    createdAt: '2026-12-22T00:00:00.000Z',
    messages: [],
    providerType: 'codex',
    approvalMode: 'auto',
    ...tab,
  },
});
const CARDS = [question('q-answer'), question('q-dismiss')];

export const answer = (
  questionId = 'q-answer',
  selected = 'next',
): ChatCommand => ({
  type: 'chat.answer_question',
  chatId: CHAT_ID,
  questionId,
  answers: [
    {
      questionId: '0',
      question: 'Which branch?',
      selectedOptions: [selected],
    },
  ],
});
export const dismiss = (questionId = 'q-dismiss'): ChatCommand => ({
  type: 'chat.dismiss_question',
  chatId: CHAT_ID,
  questionId,
});
export const BOTH = [answer(), dismiss()];
export const BOTH_OPEN = ['q-answer', 'q-dismiss'];
export const TOOLS_ON: Setup = {
  mainHosts: true,
  codexMisses: 'load_more_tools',
};
const TOOLS_OFF: Setup = { tab: { deferredToolsAllowed: false } };
const MODEL = 'gpt-5.4';
export const TRACKER = [
  { key: 'TRACKER_TOKEN', value: 'secret-value', secret: true },
] as const;
export const OWN_KEY = [
  { key: 'openai_api_key', value: 'secret-value', secret: true },
] as const;
const CLAUDE_MODEL = 'claude-sonnet-4-6';
const UNSERVED_AGENT =
  /^rejected: This chat's agent can't take an answer on the background service yet/;
const PICKED: Setup = { ...TOOLS_ON, pickedForDaemon: true };
const PICKED_CLAUDE: Setup = {
  ...PICKED,
  tab: { providerType: 'claude', model: CLAUDE_MODEL },
};
const PICKED_NO_MODEL: Setup = { ...PICKED, tab: { providerType: 'claude' } };
const PICKED_UNSERVED: Setup = {
  ...PICKED,
  daemonRunsOnly: 'claude and codex',
};
const PICKED_CODEX: Setup = { ...PICKED, tab: { model: 'gpt-5.3-codex' } };
const WORKER_TOOLS_ON: Setup = {
  pickedForDaemon: true,
  tab: { deferredToolsAllowed: true, model: MODEL },
};
const NO_HOST = 'rejected: ' + UNRUN_MESSAGE;
const ROUTES = [
  ['tools off, on the daemon', TOOLS_OFF, 'daemon'],
  ['tools on, on the daemon', WORKER_TOOLS_ON, 'daemon'],
  ['Claude with tools on, picked for the daemon', PICKED_CLAUDE, 'daemon'],
  ['no model named, picked for the daemon', PICKED_NO_MODEL, 'daemon'],
] as const;

export function settingsHold(
  variables: typeof TRACKER | typeof OWN_KEY | readonly [] | undefined,
): void {
  const config = createDefaultEnvironmentConfig('2026-01-01T00:00:00Z');
  const id = config.globalRuntimes.agent;
  const environments = config.environments.map((each) =>
    each.id === id ? { ...each, variables: [...(variables ?? [])] } : each,
  );
  const read = jest.spyOn(environmentStore, 'readEnvironmentConfig');
  if (variables)
    read.mockResolvedValue({
      data: { ...config, environments },
      encryptionAvailable: true,
    });
  else read.mockRejectedValue(new Error('unreadable'));
}

function sendPickedOnDaemon(): void {
  const pick = storedSendSettings.withStoredSendSettings;
  jest
    .spyOn(storedSendSettings, 'withStoredSendSettings')
    .mockImplementation(async (send, options) => ({
      ...(await pick(send, options)),
      [PICKED_ROUTE]: 'daemon',
    }));
  jest.spyOn(storedSendSettings, 'assertDaemonCanRun').mockResolvedValue();
}

function standInForMainLoop(sent: Window['sent']): Window['loop'] {
  const runs: Array<{ end: () => void; turn: MainHostedTurn }> = [];
  const loop = {
    goneNext: false,
    endTurns: async (): Promise<void> => {
      for (const { end, turn } of runs.splice(0)) {
        end();
        await pause(0);
        await turn.settle('completed').catch(() => undefined);
      }
    },
  };
  const run = async (
    turn: MainHostedTurn,
    text: string,
    bind: (...bound: Parameters<MainHostedTurn['inputs']['bind']>) => void,
    accepted: (gone: boolean) => void,
  ): Promise<void> => {
    const gone = loop.goneNext;
    loop.goneNext = false;
    turn.runBegan();
    turn.promptLeaves();
    turn.notePromptHandedOver();
    accepted(gone);
    let end = (): void => undefined;
    const settlement = new Promise((done) => {
      end = (): void => done({ status: 'completed' });
    });
    bind(
      { isDisposed: () => gone } as never,
      { settle: () => undefined, settlement } as never,
      () => Promise.resolve(),
    );
    if (gone) {
      await closeMainHostedTurn(turn, 'abandoned');
      return;
    }
    sent.push({ messageId: turn.target.userMessageId, text, by: 'main' });
    runs.push({ end, turn });
  };
  chatService.setSpecialNativeChatDispatcher(
    async (request) => {
      const opened = await chatService.prepareMainHostedDispatch(request, {});
      if (!('mainHosted' in opened)) return;
      try {
        await opened.openMainHosted();
        await opened.claimMainHosted('prepared');
        await run(
          opened.mainHosted,
          request.text,
          (...bound) => opened.mainHosted.inputs.bind(...bound),
          (gone) => opened.onTurnAccepted(gone),
        );
      } finally {
        await opened.release();
      }
    },
    { getMainWindow: () => null } as never,
  );
  return loop;
}

export async function withWindow(
  scope: Scope,
  {
    tab,
    mainHosts,
    offers,
    codexMisses,
    pickedForDaemon,
    payer,
    offersServed,
    daemonRunsOnly,
    defaultAgent,
    defaultModel,
    prepare,
    botPrompt,
    pairedPlan,
    planApprovals,
    deviceProjects,
    deviceStartLimitMs,
    takesFiles,
    outsideAgents,
  }: Setup,
  run: (window: Window) => Promise<void>,
): Promise<void> {
  const dataRoot = await realpath(
    await mkdtemp(join(tmpdir(), 'canopy-async-answer-')),
  );
  await seedWorkspace(dataRoot, ORDINARY);
  await seedWorkspace(dataRoot, COWORK, 'cowork');
  await mkdir(join(dataRoot, 'attachments'));
  await prepare?.(dataRoot);
  const modules = await daemonForTests();
  const policyRevision = approvalRevisions.chatTurnApprovalRevision({
    ...scope,
    chatId: CHAT_ID,
  });
  const sent: Window['sent'] = [];
  const notified: string[] = [];
  const calls: Array<{ readonly name: string; readonly params: unknown }> = [];
  const replies = new Map<string, { readonly reply: Reply; times: number }>();
  const state: Window['daemon'] = {
    older: false,
    splitting: false,
    blocked: false,
    startFailure: undefined,
    beforePairingCheck: undefined,
  };
  const attached = {
    sink: (): Promise<void> => Promise.resolve(),
    detach: (): void => undefined,
  };
  let opened: TestDaemon | undefined;
  let seeds = 0;
  const waits = modules.waits.createDaemonChatQuestionWaits({
    getRepository: () => opened?.repository,
    getTurns: () => ({
      answerWait: (_run, waitId, { kind }): Promise<never> => {
        notified.push(`${kind} ${waitId}`);
        return Promise.resolve({
          operation: { status: 'completed' },
          result: { kind: 'answerWait', outcome: 'settled' },
        } as never);
      },
    }),
  });
  const agents =
    daemonRunsOnly && modules.agents.installDaemonProviderTurnsForTest({});
  const releaseSplitLock = modules.splitLock.registerDaemonChatSplitLock(
    dataRoot,
    () => Promise.resolve(state.splitting),
  );
  const daemon = (opened = await openTestDaemon(dataRoot, {
    seams: {
      questionWaits: waits,
      ...(planApprovals && { planApprovals: planApprovals(dataRoot) }),
    },
    policyRevision,
    ...(botPrompt && { botPrompt }),
    ...(deviceStartLimitMs !== undefined && { deviceStartLimitMs }),
    ...(takesFiles && { takesFiles }),
    modelPolicy: () => (state.blocked ? 'blocked' : 'allowed'),
    startFailure: () => state.startFailure,
    ...(defaultAgent && {
      modelDefault: (): ReturnType<DaemonTurnModelDefault> =>
        Promise.resolve(
          defaultAgent === 'unread'
            ? { ok: false as const, reason: 'owner' as const }
            : {
                ok: true as const,
                model: defaultModel ?? `${defaultAgent}-default-model`,
                provider: defaultAgent,
                moved: false,
              },
        ),
    }),
    onRun: (bound) =>
      sent.push({
        messageId: bound.turnId,
        text: JSON.stringify(bound),
        by: 'daemon',
      }),
    mainHosted: ({ mainHosted }, parts, handoffs, settleRun) =>
      mainHosted.createDaemonChatMainHosted({
        ownership: parts.ownership,
        getRepository: parts.getRepository,
        foreground: handoffs.foreground(parts.ownership),
        settleRun,
        checkRemotePairing: () =>
          Promise.resolve(pairedPlan?.paired() ?? false),
        fullWindowPaired: () =>
          Promise.resolve(pairedPlan?.fullWindow() ?? false),
        ...(deviceProjects && {
          deviceProjects: (): Promise<readonly string[] | undefined> =>
            Promise.resolve().then(deviceProjects),
        }),
        pairingStatus: (bridge) => {
          if (pairedPlan)
            return Promise.resolve(pairedPlan.paired() ? 'paired' : 'revoked');
          const act = state.beforePairingCheck;
          state.beforePairingCheck = undefined;
          return Promise.resolve()
            .then(act)
            .then(() => {
              const answered = checkVoicePairing(bridge);
              return answered.paired
                ? 'paired'
                : (answered.reason ?? 'unknown');
            });
        },
        ...(outsideAgents && {
          outsideAgentRefusal: outsideAgents(parts.getRepository).startRefusal,
        }),
        leaseActive: () => true,
        toolsNamespace: 'canopy',
        offersServed: offersServed ?? true,
        controls: {
          getTurns: () => ({
            attach: (): typeof attached => attached,
          }),
          raise: async (request, until) => {
            if (!offers) throw new Error('Main is not connected.');
            return await answerMainHostedInput(
              request,
              until,
              Number.MAX_SAFE_INTEGER,
            );
          },
        },
      }),
  }));
  const { host, repository } = daemon;
  const handlers = Object.assign(
    {},
    ...(host.modules ?? []).map(({ handlers: { queries, instructions } }) => ({
      ...queries,
      ...instructions,
    })),
  ) as Record<string, ReturnType<TestDaemon['serve']> | undefined>;
  const schemaRevisions = new Map(
    (host.modules ?? []).flatMap((module) =>
      Object.entries(module.schemaRevisions ?? {}),
    ),
  );
  const call = async (
    caller: CanopyCallerDescriptor,
    name: string,
    params: unknown,
    options: { metadata?: object } = {},
  ): Promise<unknown> => {
    const [handler, definition] = [handlers[name], DEFINITIONS[name]];
    if (!handler || !definition) throw new Error(`No daemon ${name}`);
    const request = composeCanopyOperationEnvelopes(
      name,
      definition,
    ).request.safeParse({
      jsonrpc: '2.0',
      id: 0,
      method: name,
      params:
        typeof params === 'object' && options.metadata
          ? { ...params, _meta: options.metadata }
          : params,
    });
    if (!request.success)
      throw new CanopyClientError({
        kind: 'invalid_argument',
        message: `Invalid ${name} parameters or request metadata.`,
        retry: { kind: 'never' },
      });
    calls.push({ name, params });
    try {
      if (state.older && name === RESPOND)
        throw new CanopyClientError({
          kind: 'invalid_argument',
          message: 'Unrecognized key: "scope"',
          retry: { kind: 'never' },
        });
      const parsed = definition.params.parse(params);
      const real = (given: unknown): Promise<Record<string, unknown>> =>
        handler(given, {
          requestId: `daemon-${name}`,
          caller: { ...caller, dispatchTagPrincipal: 'local-desktop' },
          lease: { leaseId: 'lease-main' },
          metadata: options.metadata ?? {},
          signal: new AbortController().signal,
        }) as Promise<Record<string, unknown>>;
      const held = replies.get(name);
      if (held && (held.times -= 1) <= 0) replies.delete(name);
      return definition.result.parse(
        await (held ? held.reply(parsed, real) : real(parsed)),
      );
    } catch (error) {
      const payload = (error as { payload?: unknown }).payload;
      throw payload ? new CanopyClientError(payload as never) : error;
    }
  };
  const connection = new AbortController();
  jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
    get: (caller: CanopyCallerDescriptor) => {
      const ask = (...asked: [string, unknown, object?]): Promise<unknown> =>
        call(caller, ...asked);
      return Promise.resolve({
        client: {
          manifest: {
            schemaRevisions: state.older ? new Map() : schemaRevisions,
          },
          signal: connection.signal,
          query: ask,
          instruction: ask,
        },
      });
    },
  } as never);
  jest
    .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
    .mockResolvedValue({ authorityId: 'daemon' } as never);
  jest
    .spyOn(turnRuns, 'findWorkerRoot')
    .mockResolvedValue({ id: 'root-a' } as never);
  jest
    .spyOn(worktreeResolution, 'resolveWorktreeCwd')
    .mockReturnValue(dataRoot);
  jest
    .spyOn(offerWire, 'takesMainHostedOffers', 'get')
    .mockReturnValue(mainHosts === true);
  jest
    .spyOn(mainHostedPeer, 'hasMainHostedPeer')
    .mockReturnValue(mainHosts === true);
  settingsHold([]);
  if (codexMisses)
    jest.replaceProperty(TOOLS_ON_GAPS, 'codex', { everyChat: [codexMisses] });
  if (pickedForDaemon) sendPickedOnDaemon();
  jest
    .spyOn(daemonOwner, 'chatTurnPayer')
    .mockImplementation(() =>
      payer === 'unread'
        ? Promise.reject(new Error('No answer.'))
        : Promise.resolve(payer ?? 'subscription'),
    );
  jest
    .spyOn(modelDefault, 'answerDaemonModelDefault')
    .mockImplementation(({ provider }) =>
      Promise.resolve({
        status: 'model.default',
        selection: {
          model: 'main-default-model',
          provider: provider === 'claude' ? 'claude' : 'codex',
        },
      }),
    );
  const runtime = createDesktopRuntime({
    getChatStatePort: () => null,
    chatEventsRoute: {
      daemon: {
        open: (_params, _options, attempt) => {
          attempt.markReached();
          return Promise.resolve({ close: () => Promise.resolve() });
        },
      },
    },
  });
  setDesktopCanopyRuntime(runtime);
  const loop = standInForMainLoop(sent);
  const registration = jest
    .spyOn(ipcRegistration, 'registerIpcHandler')
    .mockImplementation(() => undefined);
  const unregister = registerWindowChatState(null, () => [], {
    dispatcher: runtime,
    resolveCaller: ({ sender: { id } }) => {
      const controllerDeviceId = resolveRemoteBridgeSender({ id });
      return controllerDeviceId === null
        ? WINDOW_CALLER
        : remoteBridgeCaller(
            { controllerDeviceId, bridgeId: id },
            WINDOW_CALLER.grants,
          );
    },
  });
  const invoke = async (
    channel: string,
    value: unknown,
    from: object = { id: 42, isDestroyed: (): boolean => false },
  ): Promise<unknown> => {
    const handler = registration.mock.calls.find(([id]) => id === channel)?.[1];
    if (!handler) throw new Error(`No ${channel} handler`);
    return (await Reflect.apply(handler, undefined, [
      { sender: from },
      value,
    ])) as unknown;
  };
  const seed: Window['seed'] = async (...mutations) => {
    await repository.transact(scope, mutations, {
      source: 'provider',
      mutationId: `seed-${(seeds += 1)}`,
    });
  };
  try {
    await seed(chatTab(tab), ...CARDS);
    await run({
      repository,
      policyRevision,
      sent,
      notified,
      loop,
      endDaemonTurn: (messageId) => {
        const turn = daemon.runs.get(messageId);
        if (!turn) throw new Error(`No turn of ${messageId} runs`);
        turn.end('completed');
      },
      seed,
      daemon: state,
      on: (operation, reply, times = 1) => {
        if (reply) replies.set(operation, { reply, times });
        else replies.delete(operation);
      },
      instruct: (name, params, idempotencyKey) =>
        call(
          WINDOW_CALLER,
          name,
          { ...params, _meta: { idempotencyKey } },
          { metadata: { idempotencyKey } },
        ),
      params: (operation) =>
        calls.flatMap(({ name, params }) =>
          name === operation ? [params] : [],
        ),
      change: async (patch) => {
        await repository.transact(
          scope,
          [{ type: 'tab.metadata_patched', tabId: CHAT_ID, patch }] as never,
          { source: 'renderer-command', chatIds: [CHAT_ID] },
        );
      },
      press: async (
        command,
        commandId,
        { from, guards, composerOwner } = {},
      ) => {
        try {
          const { outcome, reason } = (await invoke(
            IPC_CHANNELS.chatCommand,
            {
              ...createChatCommandEnvelope(scope, command, {
                ...(commandId !== undefined && { commandId }),
                ...guards,
              }),
              ...(composerOwner !== undefined && { composerOwner }),
            },
            from,
          )) as { outcome: string; reason?: string };
          return reason ? `${outcome}: ${reason}` : outcome;
        } catch (error) {
          return error instanceof CanopyOutcomeUnknownError ||
            Reflect.get(Object(error), 'runtimeCause') instanceof
              CanopyOutcomeUnknownError
            ? 'unknown'
            : `threw: ${(error as Error).message}`;
        }
      },
      pressAs: (command, { caller, origin, named, executionOptions }) => {
        const port = runtime.daemonChatStatePort;
        if (!port) throw new Error('Expected the daemon chat port');
        return dispatchTrustedChatCommand(
          {
            ...createChatCommandEnvelope(named ?? scope, command, {}),
            ...(origin ? { origin } : {}),
          },
          {
            ...createChatCommandDispatchOptions(
              port,
              runtime,
              caller ?? WINDOW_CALLER,
            ),
            ...(executionOptions ? { executionOptions } : {}),
          },
        );
      },
      openCards: async () => {
        const { tabsFile } = (await invoke(
          IPC_CHANNELS.chatGetState,
          scope,
        )) as { tabsFile: { pendingQuestions?: { requestId: string }[] } };
        return (tabsFile.pendingQuestions ?? []).map(
          ({ requestId }) => requestId,
        );
      },
      messages: async () => {
        const { messages } = await repository.page(scope, CHAT_ID);
        const { runtimeByChatId } = await repository.getState(scope, {
          chatIds: [CHAT_ID],
        });
        return {
          inChat: messages.flatMap(({ id, role }) =>
            role === 'user' ? [id] : [],
          ),
          waiting: (runtimeByChatId[CHAT_ID]?.queuedMessages ?? []).map(
            ({ request }) => request,
          ),
        };
      },
      attempt: async (messageId) => ({
        ...new modules.ports.ChatTurnLaunchAttemptsView(
          await repository.getTurnLaunchAttempts(scope),
          0,
        ).forMessage(CHAT_ID, messageId),
      }),
      openWait: async (waitId) => {
        waits.observer.opened(
          {
            turnRunId: `run-${waitId}`,
            scope: {
              workspaceId: scope.projectId,
              worktreeId: scope.worktreeId,
              chatId: CHAT_ID,
            },
          } as never,
          {
            waitId,
            waitKind: 'question',
            question: {
              questions: [
                {
                  id: '0',
                  question: 'Which branch?',
                  options: ['main', 'next'],
                },
              ],
            },
          },
        );
        await eventually(async () =>
          expect(await cardsIn(repository, scope)).toHaveProperty(waitId),
        );
      },
      restartDaemon: () =>
        modules.reconcile.reconcileDaemonChatScope(
          repository,
          scope,
          Date.now(),
        ),
    });
  } finally {
    unregister();
    restartMain();
    mainHostedPeer.resetWaitingSendsForTests();
    setDesktopCanopyRuntime(null);
    await runtime.shutdown();
    await daemon.close();
    releaseSplitLock();
    agents?.restore();
    jest.restoreAllMocks();
    await rm(dataRoot, { recursive: true, force: true, maxRetries: 10 });
  }
}

function restartMain(): void {
  resetMainHostedTurnsForTests();
  forgetAnswersForTests();
}

export async function cardsIn(
  repository: DaemonChatRepository,
  scope: Scope,
): Promise<Record<string, PersistedPendingQuestion>> {
  const { tabsFile } = await repository.getState(scope, {
    chatIds: [CHAT_ID],
  });
  return Object.fromEntries(
    (tabsFile.pendingQuestions ?? []).map((card) => [card.requestId, card]),
  );
}

export async function askIn(
  { repository }: Window,
  scope: Scope,
): Promise<void> {
  await repository.transact(scope, [chatTab(), ...CARDS], {
    source: 'provider',
    mutationId: 'seed-elsewhere',
  });
}

export async function unchanged(
  window: Window,
  act: () => Promise<void>,
): Promise<void> {
  const read = async (): Promise<unknown> => [
    await window.repository.getRevision(ORDINARY),
    await window.openCards(),
    await window.messages(),
    window.sent.length,
    window.notified.length,
  ];
  const before = await read();
  await act();
  expect(await read()).toEqual(before);
}

async function expectTakenBack(window: Window): Promise<void> {
  expect(await window.openCards()).toEqual(BOTH_OPEN);
  expect(await window.messages()).toEqual({ inChat: [], waiting: [] });
  expect(window.sent).toEqual([]);
}

export function registerAsyncQuestionAnswerRouteSuite(): void {
  describe("this computer's answer to a question an agent asked without waiting (CAN-9908 row 235)", () => {
    it.each(ROUTES)(
      '%s: an answer closes its card and reaches the agent once, however often it is pressed, and a Dismiss sends nothing',
      async (_route, setup, by) => {
        await withWindow(ORDINARY, setup, async (window) => {
          const press = (): Promise<string> => window.press(answer(), 'cmd-1');
          expect(await Promise.all([press(), press()])).toEqual([
            'applied',
            'applied',
          ]);
          expect(await press()).toBe('already_applied');
          expect(await window.press(answer())).toMatch(/^conflict: /);
          expect(await window.press(dismiss('q-answer'))).toMatch(
            /^conflict: /,
          );
          for (const other of [
            answer('q-dismiss'),
            answer('q-answer', 'main'),
            dismiss(),
          ])
            expect(await window.press(other, 'cmd-1')).toMatch(
              /^rejected: This command id is already in use/,
            );
          expect(await window.openCards()).toEqual(['q-dismiss']);
          expect(await window.press(dismiss())).toBe('applied');
          expect(await window.openCards()).toEqual([]);
          restartMain();
          expect(await press()).toMatch(/^(already_applied|unknown)$/);
          expect(window.sent).toEqual([
            {
              messageId: 'answer-cmd-1',
              by,
              text: expect.stringContaining('A: next') as string,
            },
          ]);
          expect(await window.messages()).toEqual({
            inChat: ['answer-cmd-1'],
            waiting: [],
          });
        });
      },
    );

    it.each([
      ['hold one core-daemon keeps from Codex', OWN_KEY, 'unserved'],
      ['cannot be read', undefined, 'refused'],
      ['hold only ones core-daemon gives', TRACKER, 'daemon'],
      ['are empty', [], 'daemon'],
    ] as const)(
      'tools off: an answer runs where the variables of the Settings reach it when they %s',
      async (_which, variables, by) => {
        const setup = { ...TOOLS_ON, tab: { ...TOOLS_OFF.tab, model: MODEL } };
        await withWindow(ORDINARY, setup, async (window) => {
          settingsHold(variables);
          if (by === 'refused') {
            expect(await window.press(answer(), 'cmd-env')).toMatch(
              /environment variables from your Settings/,
            );
            expect(window.sent).toEqual([]);
            expect(window.params(RESPOND)).toEqual([]);
            expect(await window.openCards()).toEqual(BOTH_OPEN);
            return;
          }
          if (by === 'unserved') {
            expect(await window.press(answer(), 'cmd-env')).toBe(NO_HOST);
            await expectTakenBack(window);
            expect(JSON.stringify(window.params(RESPOND))).not.toMatch(
              /openai_api_key|secret-value/,
            );
            return;
          }
          expect(await window.press(answer(), 'cmd-env')).toBe('applied');
          expect(window.sent).toEqual([
            {
              messageId: 'answer-cmd-env',
              by,
              text: expect.stringContaining('A: next') as string,
            },
          ]);
          expect(JSON.stringify(window.params(RESPOND))).not.toMatch(
            /TRACKER_TOKEN|openai_api_key|secret-value/,
          );
        });
      },
    );

    it.each([
      ['a withheld variable', OWN_KEY, 'unserved'],
      ['unreadable Settings', undefined, 'daemon'],
    ] as const)(
      'routes an answer with %s through %s when the daemon is picked',
      async (_which, variables, by) => {
        await withWindow(ORDINARY, PICKED_CODEX, async (window) => {
          settingsHold(variables);
          if (by === 'unserved') {
            expect(await window.press(answer(), 'cmd-env')).toBe(NO_HOST);
            await expectTakenBack(window);
            expect(JSON.stringify(window.params(RESPOND))).not.toMatch(
              /openai_api_key|secret-value/,
            );
            return;
          }
          expect(await window.press(answer(), 'cmd-env')).toBe('applied');
          expect(window.sent).toMatchObject([
            { messageId: 'answer-cmd-env', by },
          ]);
        });
      },
    );

    it('tools off: an answer only core-daemon could run is refused while it would miss a variable, and its card stays open', async () => {
      await withWindow(ORDINARY, TOOLS_OFF, async (window) => {
        settingsHold(OWN_KEY);
        expect(await window.press(answer(), 'cmd-env')).toMatch(
          /environment variables from your Settings/,
        );
        expect(window.params(RESPOND)).toEqual([]);
        await expectTakenBack(window);
      });
    });

    it.each([
      ['the save, on the daemon', TOOLS_OFF, RESPOND],
      ['the launch, on the daemon', TOOLS_OFF, LAUNCH],
      ['the save with tools on', WORKER_TOOLS_ON, RESPOND],
      ['the save, picked for the daemon', PICKED_CLAUDE, RESPOND],
      ['the launch, picked for the daemon', PICKED_CLAUDE, LAUNCH],
    ] as const)(
      'a lost reply to %s is asked again as the same request: one message, one turn',
      async (_what, setup, operation) => {
        await withWindow(ORDINARY, setup, async (window) => {
          window.on(operation, lostReply);
          expect(await window.press(answer(), 'cmd-lost')).toMatch(
            /^(already_)?applied$/,
          );
          const [asked, again] = window.params(operation);
          if (operation === RESPOND) expect(again).toEqual(asked);
          expect(window.sent).toHaveLength(1);
          expect(await window.messages()).toEqual({
            inChat: ['answer-cmd-lost'],
            waiting: [],
          });
          expect(await window.openCards()).toEqual(['q-dismiss']);
        });
      },
    );

    it.each(ROUTES)(
      '%s: a saved answer that may not run is taken back with its card open again, and the next one is sent once',
      async (_route, setup) => {
        await withWindow(ORDINARY, setup, async (window) => {
          let tier = 0;
          const faults: Array<
            [name: string, start: () => unknown, end?: () => unknown]
          > = [
            [
              'its launch is refused',
              () => void (window.daemon.blocked = true),
              () => void (window.daemon.blocked = false),
            ],
            [
              'core-daemon restarts before the launch',
              () => window.on(LAUNCH, first(window.restartDaemon)),
            ],
            [
              'the chat got stricter while its save was lost',
              () =>
                window.on(RESPOND, async (params, real) => {
                  await real(params);
                  await window.change({ planMode: true });
                  throw new Error('The connection closed.');
                }),
              () => window.change({ planMode: false }),
            ],
            [
              'approval rules changed after the save',
              () => {
                jest
                  .spyOn(approvalRevisions, 'chatTurnPolicyTierRevision')
                  .mockImplementation(() => tier);
                window.on(RESPOND, async (params, real) => {
                  const saved = await real(params);
                  tier += 1;
                  return saved;
                });
              },
            ],
          ];
          for (const [index, [fault, start, end]] of faults.entries()) {
            await start();
            expect([fault, await window.press(answer(), `f-${index}`)]).toEqual(
              [fault, expect.stringMatching(/^rejected: /)],
            );
            await expectTakenBack(window);
            await end?.();
          }
          expect(await window.press(answer(), 'cmd-new')).toBe('applied');
          expect(window.sent.map(({ messageId }) => messageId)).toEqual([
            'answer-cmd-new',
          ]);
        });
      },
    );

    it('an answer whose fate nobody confirms is never called refused, and never sent twice', async () => {
      for (const setup of [TOOLS_OFF, PICKED_CLAUDE])
        await withWindow(ORDINARY, setup, async (window) => {
          window.on(LAUNCH, lostReply, Infinity);
          expect(await window.press(answer(), 'cmd-1')).toBe('unknown');
          window.on(LAUNCH);
          expect(await window.press(answer(), 'cmd-1')).not.toMatch(
            /rejected|conflict/,
          );
          expect(window.sent).toHaveLength(1);
          expect(await window.openCards()).toEqual(['q-dismiss']);
        });
      await withWindow(ORDINARY, TOOLS_ON, async (window) => {
        window.on(RESPOND, lostReply, 2);
        expect(await window.press(answer(), 'cmd-1')).toBe('unknown');
        expect(await window.openCards()).toEqual(['q-dismiss']);
        expect(await window.press(answer(), 'cmd-1')).toMatch(/^rejected: /);
        await expectTakenBack(window);
        expect(await window.press(answer(), 'cmd-2')).toBe(NO_HOST);
        await expectTakenBack(window);
      });
    });

    it('a Stop before the hand-over ends the answer, and a repeat does not call it sent', async () => {
      await withWindow(ORDINARY, TOOLS_OFF, async (window) => {
        window.on(
          LAUNCH,
          first(() =>
            stopDaemonLaunchedTurn(
              { ...ORDINARY, chatId: CHAT_ID },
              {
                caller: () => WINDOW_CALLER,
                oneWindow: false,
                stopLostTerminal: () => Promise.resolve(false),
              },
            ),
          ),
        );
        await window.press(answer(), 'cmd-1');
        expect(await window.attempt('answer-cmd-1')).toMatchObject({
          state: 'stopped',
        });
        expect(await window.press(answer(), 'cmd-1')).toMatch(/^rejected: /);
        expect(window.sent).toEqual([]);
      });
    });

    it.each([
      ['runs once when that turn ends', false],
      ['opens its card again when the agent is blocked by then', true],
    ] as const)(
      'an answer behind a running turn waits with its card closed, and %s',
      async (_what, gone) => {
        const setup: Setup = { ...WORKER_TOOLS_ON, offersServed: false };
        await withWindow(ORDINARY, setup, async (window) => {
          const late = (): Promise<string> =>
            window.press(answer('q-dismiss'), 'cmd-late');
          expect(await window.press(answer(), 'cmd-1')).toBe('applied');
          expect(await late()).toBe('applied');
          expect(await late()).toBe('already_applied');
          expect(await window.openCards()).toEqual([]);
          expect((await window.messages()).waiting).toEqual([
            expect.not.objectContaining({ remoteInput: true }),
          ]);
          expect(await window.attempt('answer-cmd-late')).not.toHaveProperty(
            'pairedSender',
          );
          window.daemon.blocked = gone;
          window.endDaemonTurn('answer-cmd-1');
          await eventually(async () => {
            expect((await window.messages()).waiting).toEqual([]);
            expect(await window.openCards()).toEqual(gone ? ['q-dismiss'] : []);
            expect(window.sent).toHaveLength(gone ? 1 : 2);
          });
          expect((await window.messages()).inChat).toEqual([
            'answer-cmd-1',
            'answer-cmd-late',
          ]);
          const attempt = await window.attempt('answer-cmd-late');
          if (gone) {
            expect(attempt).toMatchObject({
              state: 'rejected',
              reason: 'model_policy_blocked',
            });
            expect(attempt).not.toHaveProperty('claim');
          } else {
            expect(window.sent[1]).toMatchObject({
              messageId: 'answer-cmd-late',
              by: 'daemon',
            });
            expect(window.sent[1]?.text).toContain('A: next');
          }
        });
      },
    );

    it('routes answers by the saved agent and model with tools on or off', async () => {
      const claude = { providerType: 'claude', model: CLAUDE_MODEL } as const;
      const codex = { model: 'gpt-5.3-codex' } as const;
      for (const [tab, deferredToolsAllowed, by, unserved] of [
        [claude, true, 'daemon'],
        [claude, false, 'daemon'],
        [{}, false, 'daemon'],
        [codex, false, 'daemon'],
        [codex, true, 'daemon'],
        [codex, undefined, 'daemon'],
        [codex, true, 'unserved', 'own_key'],
      ] as const)
        await withWindow(
          ORDINARY,
          { mainHosts: true, tab: { deferredToolsAllowed, ...tab } },
          async (window) => {
            jest
              .spyOn(daemonOwner, 'unservedTurnBilling')
              .mockResolvedValue(unserved);
            if (unserved) {
              expect(await window.press(answer(), 'cmd-1')).toBe(NO_HOST);
              await expectTakenBack(window);
              return;
            }
            expect(await window.press(answer(), 'cmd-1')).toBe('applied');
            expect(window.sent.map((turn) => turn.by)).toEqual([by]);
          },
        );
    });

    it.each(['service_uses_own_login', 'service_kind_unread'] as const)(
      'tools off: an answer stays open when the background service may not have its logins (%s)',
      async (reason) => {
        await withWindow(
          ORDINARY,
          {
            ...TOOLS_ON,
            tab: { deferredToolsAllowed: false, model: 'gpt-5.3-codex' },
          },
          async (window) => {
            jest
              .spyOn(loginKind, 'keptByServiceLogins')
              .mockResolvedValue(reason);
            expect(await window.press(answer(), 'cmd-1')).toBe(NO_HOST);
            await expectTakenBack(window);
          },
        );
      },
    );

    it('runs the answer of a Cowork folder on the daemon once it is picked for it', async () => {
      const setup: Setup = {
        ...PICKED_CLAUDE,
        prepare: (dataRoot) => seedWorkspace(dataRoot, COWORK_FOLDER, 'cowork'),
      };
      await withWindow(COWORK_FOLDER, setup, async (window) => {
        expect(await window.press(answer(), 'cmd-1')).toBe('applied');
        expect(window.sent).toMatchObject([
          { messageId: 'answer-cmd-1', by: 'daemon' },
        ]);
        expect(await window.openCards()).toEqual(['q-dismiss']);
      });
    });

    it.each([
      ['AI Credits', 'ai_credits', true],
      ['the account proxy', 'account_proxy', false],
      ['the model gateway', 'model_gateway', false],
      ['the subscription', 'subscription', false],
      ['nobody the app could name', 'unread', false],
    ] as const)(
      'states that %s pays, and says the same when a lost save is asked again',
      async (_who, payer, credits) => {
        const setup: Setup = {
          ...PICKED_CLAUDE,
          payer,
          tab: {
            ...PICKED_CLAUDE.tab,
            ...(credits && {
              aiCreditsRouting: {
                active: true,
                scope: 'persistent',
                activatedAt: 1,
              },
            }),
          },
        };
        await withWindow(ORDINARY, setup, async (window) => {
          window.on(RESPOND, lostReply);
          expect(await window.press(answer(), 'cmd-1')).toMatch(
            /^(already_)?applied$/,
          );
          const [asked, again] = window.params(RESPOND);
          expect(asked).toMatchObject({
            launchIntent: {
              billing: {
                from: 'composer',
                displayed: payer === 'unread' ? 'pending' : payer,
                choice: credits
                  ? { kind: 'ai_credits', scope: 'persistent', activatedAt: 1 }
                  : { kind: 'default' },
              },
            },
          });
          expect(again).toEqual(asked);
          expect(window.sent).toHaveLength(1);
        });
      },
    );

    it('asks who pays for the model the app itself would start a chat without one on', async () => {
      await withWindow(ORDINARY, PICKED_NO_MODEL, async (window) => {
        expect(await window.press(answer(), 'cmd-1')).toBe('applied');
        expect(jest.mocked(daemonOwner.chatTurnPayer)).toHaveBeenCalledWith(
          'claude',
          'main-default-model',
          expect.objectContaining({ ...ORDINARY, chatId: CHAT_ID }),
        );
        expect(window.sent[0]?.text).toContain('main-default-model');
      });
    });

    it('an answer behind a running turn waits once with its card closed, also on the daemon', async () => {
      await withWindow(
        ORDINARY,
        { ...PICKED_CODEX, offers: true },
        async (window) => {
          const late = (): Promise<string> =>
            window.press(answer('q-dismiss'), 'cmd-late');
          expect(await window.press(answer(), 'cmd-1')).toBe('applied');
          expect(await late()).toBe('applied');
          expect(await late()).toBe('already_applied');
          expect(await window.openCards()).toEqual([]);
          expect((await window.messages()).waiting).toEqual([
            expect.objectContaining({ userMessageId: 'answer-cmd-late' }),
          ]);
          expect(window.sent).toHaveLength(1);
        },
      );
    });

    it.each(['claude', 'codex'] as const)(
      'runs an answer in an Ollama chat on the agent the chat saved, %s, on core-daemon',
      async (executionHarness) => {
        const tab = {
          providerType: 'ollama',
          executionHarness,
          model: 'ollama-llama3.2:latest',
        } as const;
        await withWindow(ORDINARY, { ...PICKED, tab }, async (window) => {
          expect(await window.press(answer(), 'cmd-1')).toBe('applied');
          expect(window.sent).toMatchObject([
            { messageId: 'answer-cmd-1', by: 'daemon' },
          ]);
          expect(window.sent[0]?.text).toContain('ollama-llama3.2:latest');
          expect(await window.openCards()).toEqual(['q-dismiss']);
        });
      },
    );

    it.each([
      ['copilot', 'copilot:some-model'],
      ['ollama', 'some-model'],
    ] as const)(
      'refuses an answer to %s before the save while the daemon cannot run it, and never falls back to main',
      async (providerType, model) => {
        const tab = { providerType, model };
        await withWindow(
          ORDINARY,
          { ...PICKED_UNSERVED, tab },
          async (window) => {
            await unchanged(window, async () =>
              expect(await window.press(answer(), 'cmd-1')).toMatch(
                UNSERVED_AGENT,
              ),
            );
            expect(window.params(LAUNCH)).toEqual([]);
            await expectTakenBack(window);
          },
        );
        await withWindow(ORDINARY, { ...TOOLS_ON, tab }, async (window) => {
          expect(await window.press(answer(), 'cmd-1')).toBe(NO_HOST);
          await expectTakenBack(window);
        });
      },
    );

    it('runs an answer to Cursor on core-daemon, whether or not it is picked for it', async () => {
      const tab = {
        providerType: 'cursor',
        model: 'cursor:some-model',
      } as const;
      for (const setup of [PICKED, TOOLS_ON])
        await withWindow(ORDINARY, { ...setup, tab }, async (window) => {
          expect(await window.press(answer(), 'cmd-1')).toBe('applied');
          expect(window.sent).toMatchObject([
            { messageId: 'answer-cmd-1', by: 'daemon' },
          ]);
        });
    });

    it('runs an answer to OpenCode on the daemon, which runs its turns', async () => {
      const tab = {
        providerType: 'opencode',
        model: 'opencode:some%2Fmodel',
      } as const;
      await withWindow(ORDINARY, { ...PICKED, tab }, async (window) => {
        expect(await window.press(answer(), 'cmd-1')).toBe('applied');
        expect(window.sent).toMatchObject([
          { messageId: 'answer-cmd-1', by: 'daemon' },
        ]);
        expect(await window.openCards()).toEqual(['q-dismiss']);
      });
    });

    it.each([
      ['the default is Cursor', 'cursor', {}],
      ['a model is named without its agent', 'claude', { model: 'some-model' }],
    ] as const)(
      'refuses an answer before the save in a chat that stores no agent, when %s',
      async (_what, defaultAgent, named) => {
        const setup: Setup = {
          ...PICKED_UNSERVED,
          tab: { providerType: undefined, ...named },
          defaultAgent,
        };
        await withWindow(ORDINARY, setup, async (window) => {
          await unchanged(window, async () =>
            expect(await window.press(answer(), 'cmd-1')).toMatch(
              UNSERVED_AGENT,
            ),
          );
          expect(window.params(LAUNCH)).toEqual([]);
          await expectTakenBack(window);
        });
      },
    );

    it('runs an answer in a chat that stores no agent on the default the daemon can run, and takes it back when nobody can read the default', async () => {
      const setup: Setup = { ...PICKED, tab: { providerType: undefined } };
      await withWindow(
        ORDINARY,
        { ...setup, defaultAgent: 'claude' },
        async (window) => {
          expect(await window.press(answer(), 'cmd-1')).toBe('applied');
          expect(window.sent).toMatchObject([
            { messageId: 'answer-cmd-1', by: 'daemon' },
          ]);
          expect(window.sent[0]?.text).toContain('claude-default-model');
          expect(await window.openCards()).toEqual(['q-dismiss']);
        },
      );
      await withWindow(
        ORDINARY,
        { ...setup, defaultAgent: 'unread' },
        async (window) => {
          expect(await window.press(answer(), 'cmd-1')).toMatch(/^rejected: /);
          await expectTakenBack(window);
        },
      );
    });

    it('refuses an answer that would wait behind a running turn when the daemon, which alone runs the queue, cannot run its agent', async () => {
      const setup: Setup = {
        ...PICKED_UNSERVED,
        ...PICKED_CODEX,
        offersServed: false,
      };
      await withWindow(ORDINARY, setup, async (window) => {
        expect(await window.press(answer(), 'cmd-1')).toBe('applied');
        await window.change({
          providerType: 'cursor',
          model: 'cursor:some-model',
        });
        const launches = window.params(LAUNCH).length;
        await unchanged(window, async () =>
          expect(await window.press(answer('q-dismiss'), 'cmd-2')).toMatch(
            UNSERVED_AGENT,
          ),
        );
        expect(window.params(LAUNCH)).toHaveLength(launches);
        expect(await window.openCards()).toEqual(['q-dismiss']);
        expect(await window.messages()).toEqual({
          inChat: ['answer-cmd-1'],
          waiting: [],
        });
        await window.change({ providerType: 'codex', model: 'gpt-5.3-codex' });
        expect(await window.press(answer('q-dismiss'), 'cmd-3')).toBe(
          'applied',
        );
        expect((await window.messages()).waiting).toEqual([
          expect.objectContaining({ userMessageId: 'answer-cmd-3' }),
        ]);
      });
    });

    const plugins = {
      collectionIds: ['collection-1'],
      pluginRefs: [],
      skillRefs: [],
    };

    it.each<[string, Partial<PersistedChatTab>, 'daemon' | 'unserved']>([
      ['ordinary', {}, 'daemon'],
      ['Auto', { modelSelectionMode: 'auto' }, 'daemon'],
      ['plugin collection', { pluginSelections: plugins }, 'unserved'],
      ['Claude Code interface', { interfaceMode: 'claude-code' }, 'unserved'],
      [
        'selected plugin',
        {
          pluginSelections: {
            collectionIds: [],
            pluginRefs: [{ marketplaceId: 'market', pluginName: 'lint' }],
            skillRefs: [],
          },
        },
        'unserved',
      ],
    ])(
      'runs a tools-on answer only with its saved choices: %s',
      async (_name, choices, by) => {
        await withWindow(
          ORDINARY,
          {
            mainHosts: true,
            tab: {
              ...PICKED_CLAUDE.tab,
              deferredToolsAllowed: true,
              ...choices,
            },
          },
          async (window) => {
            jest
              .spyOn(daemonOwner, 'unservedTurnBilling')
              .mockResolvedValue(undefined);
            jest
              .spyOn(turnCapabilities, 'capabilitiesForDaemonTurn')
              .mockResolvedValue({ skills: [], plugins: [], unprepared: [] });
            const dispatch = jest.spyOn(
              chatService,
              'dispatchLocalWorktreeChatMessage',
            );
            const press = (): Promise<string> =>
              window.press(answer(), 'cmd-real');
            if (by === 'unserved') {
              await expect(press()).resolves.toBe(NO_HOST);
              await expectTakenBack(window);
              expect(dispatch).toHaveBeenCalledTimes(1);
              expect(dispatch.mock.calls[0]?.[0]).toMatchObject({
                asyncQuestionId: 'q-answer',
                model: CLAUDE_MODEL,
                deferredToolsAllowed: true,
                ...choices,
              });
              return;
            }
            await expect(press()).resolves.toBe('applied');
            await expect(press()).resolves.toBe('already_applied');
            expect(window.sent).toMatchObject([
              { messageId: 'answer-cmd-real', by },
            ]);
            expect(await window.openCards()).toEqual(['q-dismiss']);
            expect(await window.messages()).toEqual({
              inChat: ['answer-cmd-real'],
              waiting: [],
            });
            expect(dispatch).not.toHaveBeenCalled();
            const [params] = window.params(RESPOND) as {
              launchIntent?: object;
            }[];
            expect(params?.launchIntent).toMatchObject({
              model: { selectedModelId: CLAUDE_MODEL },
            });
            expect(params?.launchIntent).not.toHaveProperty(
              'modelSelectionMode',
            );
            const { tabsFile } = await window.repository.getState(ORDINARY, {
              chatIds: [CHAT_ID],
            });
            expect(tabsFile.tabs[0]).toMatchObject({
              model: CLAUDE_MODEL,
              ...choices,
            });
          },
        );
      },
    );

    it('refuses what the daemon cannot carry before core-daemon is asked when the app cannot host', async () => {
      for (const [tab, words] of [
        [{ pluginSelections: plugins }, /plugins or interface/],
      ] as const)
        await withWindow(
          ORDINARY,
          {
            pickedForDaemon: true,
            tab: { ...PICKED_CLAUDE.tab, ...tab, deferredToolsAllowed: true },
          },
          async (window) => {
            jest
              .spyOn(daemonOwner, 'unservedTurnBilling')
              .mockResolvedValue(undefined);
            const capabilities = jest
              .spyOn(turnCapabilities, 'capabilitiesForDaemonTurn')
              .mockResolvedValue({ skills: [], plugins: [], unprepared: [] });
            await unchanged(window, async () =>
              expect(await window.press(answer(), 'cmd-1')).toMatch(words),
            );
            if ('pluginSelections' in tab)
              expect(capabilities.mock.calls[0]?.[0]).toMatchObject({
                provider: 'claude',
                selections: plugins,
              });
            expect(window.params(RESPOND)).toEqual([]);
          },
        );
    });

    it('nothing is saved while the settings, the view, the owner or the worktree of the chat do not allow the answer', async () => {
      await withWindow(ORDINARY, WORKER_TOOLS_ON, async (window) => {
        const refused = async (
          command: ChatCommand,
          result: RegExp,
          guards?: Press['guards'],
        ): Promise<void> =>
          unchanged(window, async () =>
            expect(await window.press(command, undefined, { guards })).toMatch(
              result,
            ),
          );
        window.on(
          SETTINGS,
          async (params, real) => {
            const { chat, ...read } = await real(params);
            const { answered, ...rest } = chat as { answered: string[] };
            return {
              ...read,
              chat: {
                ...rest,
                answered: answered.filter(
                  (name) => name !== 'pluginSelections',
                ),
              },
            };
          },
          Infinity,
        );
        await refused(answer(), /^rejected: /);
        expect(window.params(RESPOND)).toEqual([]);
        window.on(SETTINGS);
        window.daemon.splitting = true;
        await refused(answer(), /^rejected: /);
        window.daemon.splitting = false;
        const expectedRevision =
          (await window.repository.getRevision(ORDINARY)) - 1;
        for (const command of BOTH)
          await refused(command, /^conflict: Expected/, { expectedRevision });
        await window.seed(
          question('q-owned', {}, 'async', { questionOwner: 'other-owner' }),
        );
        await refused(dismiss('q-owned'), /asked for another owner/);
        window.on(
          SETTINGS,
          first(() => window.change({ model: 'moved' })),
        );
        expect(await window.press(answer())).toMatch(
          /^rejected: This chat's settings changed/,
        );
        expect((await window.messages()).inChat).toEqual([]);
        expect(await window.press(answer())).toBe('applied');
        expect(window.sent).toHaveLength(1);
      });
    });

    it('settles only the card in the named workspace when another has the same ids, also across an update of core-daemon', async () => {
      await withWindow(ORDINARY, TOOLS_OFF, async (window) => {
        await askIn(window, COWORK);
        const elsewhere = await cardsIn(window.repository, COWORK);
        await unchanged(window, async () => {
          for (const chats of [
            [COWORK, ORDINARY],
            [ORDINARY, COWORK],
          ])
            await expect(
              respondDaemonChatQuestion({ requestId: 'q-dismiss', chats }),
            ).rejects.toMatchObject({
              payload: {
                message: expect.stringContaining(
                  'more than one workspace',
                ) as string,
              },
            });
          window.daemon.older = true;
          for (const command of BOTH)
            expect(await window.press(command)).toMatch(/^rejected: /);
        });
        expect(window.params(RESPOND)).toEqual([]);
        window.daemon.older = false;
        window.on(
          RESPOND,
          async (params, real) => ({
            ...(await real(params)),
            workspaceId: COWORK.projectId,
            worktreeId: COWORK.worktreeId,
          }),
          Infinity,
        );
        expect(await window.press(answer(), 'cmd-other')).toBe('unknown');
        window.on(RESPOND);
        expect(window.params(LAUNCH)).toEqual([]);
        expect(window.sent).toEqual([]);
        expect(await window.press(dismiss())).toBe('applied');
        expect(await cardsIn(window.repository, COWORK)).toEqual(elsewhere);
      });
    });

    it('refuses an unproven device, Portal and an agent before core-daemon is asked', async () => {
      await withWindow(ORDINARY, TOOLS_OFF, async (window) => {
        const agent = { ...WINDOW_CALLER, clientInstanceId: 'agent-chat-send' };
        await unchanged(window, async () => {
          for (const command of BOTH)
            for (const as of [
              { executionOptions: { remoteController: true as const } },
              { executionOptions: { canCommitSend: (): boolean => true } },
              { origin: 'portal' as const },
              { caller: agent },
            ])
              await expect(window.pressAs(command, as)).rejects.toMatchObject({
                payload: { kind: 'capability_unavailable' },
              });
        });
        expect(window.params(RESPOND)).toEqual([]);
      });
    });
  });
}
