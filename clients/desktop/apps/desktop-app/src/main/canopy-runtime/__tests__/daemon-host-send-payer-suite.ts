import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair, type Duplex } from 'node:stream';
import type { createCanopyClient } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { DESKTOP_DISPATCH_TAG_PRINCIPAL } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { buildUserMessage } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import type {
  ChatSendMessageRequest,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import type {
  CanopyHandlerContext,
  PlatformByteStream,
} from '@canopy/core-runtime';
import type * as CoreRuntimeModule from '@canopy/core-runtime';
import type * as CoreRuntimeNodeModule from '@canopy/core-runtime/node';
import { createCanopyFramedConnection } from '@canopy/core-transport';
import { AGENT_HOST_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import {
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_RESUME_BUSY_REASON,
  CoreChatTranscriptPageResultSchema,
  CORE_CHAT_TURN_LAUNCH_AGENT_SENDER_REVISION,
  chatSendCommandId,
  CORE_CHAT_TURN_LAUNCH_BILLING_REVISION,
  CORE_CHAT_PINNED_RESUME_MESSAGES,
  CORE_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CoreChatPinnedResumeRefusal,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
  type WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import type { DaemonAgentWorker } from '../../../../../core-daemon/src/agent-host-worker';
import type { DaemonChatTurnAttempts } from '../../../../../core-daemon/src/chat-turn-launch';
import type { MainHostedRaise } from '../../../../../core-daemon/src/chat-turn-main-hosted-controls';
import type * as DaemonChatHostModule from '../../../../../core-daemon/src/chat-host';
import type { DaemonChatHost } from '../../../../../core-daemon/src/chat-host';
import type * as DaemonMessagingModule from '../../../../../core-daemon/src/chat-host-messaging';
import type * as DaemonLaunchModule from '../../../../../core-daemon/src/chat-turn-launch';
import type * as DaemonFactsModule from '../../../../../core-daemon/src/chat-turn-facts';
import type * as DaemonCredentialsModule from '../../../../../core-daemon/src/chat-turn-credentials';
import type * as DaemonHandoffModule from '../../../../../core-daemon/src/chat-turn-handoff';
import type * as DaemonOwnershipModule from '../../../../../core-daemon/src/chat-turn-ownership';
import type * as DaemonRowsModule from '../../../../../core-daemon/src/worktree-row-source';
import type * as DaemonPortsModule from '../../../../../core-daemon/src/chat-host-ports';
import type * as DaemonUnstartedModule from '../../../../../core-daemon/src/chat-unstarted-turn';
import type * as DaemonTurnStarterModule from '../../../../../core-daemon/src/chat-turn-starter';
import type * as DaemonTurnAuditModule from '../../../../../core-daemon/src/chat-turn-run-audit';
import type * as DaemonMainHostedModule from '../../../../../core-daemon/src/chat-turn-main-hosted';
import type * as DaemonKeptSessionsModule from '../../../../../core-daemon/src/agent-claude-kept-sessions';
import type * as DaemonSecretToolsModule from '../../../../../core-daemon/src/agent-secret-turn-tools';
import type * as DaemonOperationsModule from '@canopy/core-runtime/node/operations/daemon';
import * as Observability from '../../observability';
import type { ObservabilityService } from '../../observability/service';
import {
  beginApprovalModeTransition,
  clearLiveApprovalMode,
} from '../../approvals/live-approval-modes';
import {
  routeChatMessagingInstructions,
  type DaemonChatMessagingWrites,
} from '../daemon-chat-messaging-route';
import type { DaemonChatTurnLaunchWrites } from '../daemon-chat-turn-launch-route';
import {
  createDaemonChatTurnAuditImport,
  type DaemonChatTurnAuditImport,
} from '../daemon-chat-turn-audit-route';
import {
  endDaemonSendWaits,
  routeChatSendToDaemon,
  type TrustedHostSend,
} from '../daemon-chat-send-launch';
import { runScheduleThroughService } from '../../automations/__tests__/scheduled-run-through-service';
import type { StoredBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import type { PipelineSenderSource } from '../../agent-messaging/sender-context';
import { CoreChatMessageSendAgentSendSchema } from '@canopy/protocol/canopy-core';
import { messageOrigins } from '@canopy/core-runtime/node/chat/state/services/chat-input-bot-origins';
import * as chatSession from '../daemon-chat-session';
import type { LocalComposerPress } from '../local-composer-press';
import { savedSendRefusal } from '../saved-send-refusal';
import { endUnstartedSendWithOutcome } from '../unstarted-send';
import type { DaemonChatEventsSession } from '../daemon-chat-events-route';
import { buildAutomationInfoMessage } from '../../services/automation-info-message';
import { sendRetryThroughCommandPort } from '../../lib/transient-error-retry-service';
import { buildTrustedAutoResume } from '../../lib/trusted-auto-resume';
import {
  createDaemonAutomationRunSend,
  type AutomationRunSendWatch,
} from '../daemon-automation-run-send';
import { createDaemonHostChatSend } from '../daemon-host-chat-send';
import { asOwnUsageResume } from '../own-usage-resume';
import * as offerWire from '../daemon-chat-main-hosted-offer-wire';

const PROVEN_PEER_GRANT = 'core.chat.agentSend';
const WORKSPACE_ID = 'ws-s29a-queue';
const WORKTREE_UUID = '00000000-0000-4000-8000-000000002901';
export const SCOPE = {
  projectId: WORKSPACE_ID,
  worktreeId: WORKTREE_UUID,
} as const;
const NOW = Date.parse('2026-12-11T15:00:00.000Z');
const WORKTREE_KEY = 'wt-s29a-main';

const LEDGER_DAEMON_ROWS: readonly StorageOwnershipRow[] =
  STORAGE_OWNERSHIP.map((row): StorageOwnershipRow =>
    row.id === 'operation_ledger'
      ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
      : row,
  );

function allDaemonRows(): readonly StorageOwnershipRow[] {
  const agentIds = new Set<string>(AGENT_HOST_NAMESPACES);
  const existing = new Set<string>(LEDGER_DAEMON_ROWS.map((row) => row.id));
  return [
    ...LEDGER_DAEMON_ROWS.map((row): StorageOwnershipRow =>
      agentIds.has(row.id)
        ? { ...row, transitionOwner: 'daemon', currentWriters: ['daemon'] }
        : row,
    ),
    ...AGENT_HOST_NAMESPACES.filter((id) => !existing.has(id)).map(
      (id): StorageOwnershipRow => ({
        id,
        transitionOwner: 'daemon',
        currentWriters: ['daemon'],
        schemaVersion: 1,
        backupPolicy: 'required_before_flip',
      }),
    ),
  ];
}
const ALL_DAEMON_ROWS = allDaemonRows();

async function seedWorkspace(root: string): Promise<void> {
  const dir = join(root, 'workspaces', WORKSPACE_ID);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'workspace.json'),
    JSON.stringify({ version: 1, id: WORKSPACE_ID, type: 'single-repo' }),
    'utf8',
  );
  await writeFile(
    join(dir, 'worktrees.json'),
    JSON.stringify({
      version: 2,
      worktrees: [
        {
          uuid: WORKTREE_UUID,
          storageKey: WORKTREE_KEY,
          displayName: WORKTREE_KEY,
          branchName: 'main',
          createdAt: '2026-12-11T00:00:00.000Z',
        },
      ],
    }),
    'utf8',
  );
}

async function asTheAppReceives(error: unknown): Promise<unknown> {
  if (!(error instanceof Error) || error.name !== 'CanopyOperationError')
    return error;
  const { CanopyClientError } = await import('@canopy/core-client');
  return new CanopyClientError((error as CanopyOperationError).payload);
}

async function loadDaemon(): Promise<{
  readonly chatHost: typeof DaemonChatHostModule;
  readonly messaging: typeof DaemonMessagingModule;
  readonly launch: typeof DaemonLaunchModule;
  readonly facts: typeof DaemonFactsModule;
  readonly credentials: typeof DaemonCredentialsModule;
  readonly handoff: typeof DaemonHandoffModule;
  readonly ownership: typeof DaemonOwnershipModule;
  readonly rows: typeof DaemonRowsModule;
  readonly ports: typeof DaemonPortsModule;
  readonly turnAudit: typeof DaemonTurnAuditModule;
  readonly turnStarter: typeof DaemonTurnStarterModule;
  readonly operations: typeof DaemonOperationsModule;
  readonly mainHosted: typeof DaemonMainHostedModule;
  readonly keptSessions: typeof DaemonKeptSessionsModule;
  readonly secretTools: typeof DaemonSecretToolsModule;
  readonly runtime: typeof CoreRuntimeModule;
  readonly control: typeof CoreRuntimeNodeModule;
}> {
  let loaded: Awaited<ReturnType<typeof loadDaemon>> | undefined;
  await jest.isolateModulesAsync(async () => {
    loaded = {
      chatHost: await import('../../../../../core-daemon/src/chat-host'),
      messaging:
        await import('../../../../../core-daemon/src/chat-host-messaging'),
      launch: await import('../../../../../core-daemon/src/chat-turn-launch'),
      facts: await import('../../../../../core-daemon/src/chat-turn-facts'),
      credentials:
        await import('../../../../../core-daemon/src/chat-turn-credentials'),
      handoff: await import('../../../../../core-daemon/src/chat-turn-handoff'),
      ownership:
        await import('../../../../../core-daemon/src/chat-turn-ownership'),
      rows: await import('../../../../../core-daemon/src/worktree-row-source'),
      ports: await import('../../../../../core-daemon/src/chat-host-ports'),
      turnAudit:
        await import('../../../../../core-daemon/src/chat-turn-run-audit'),
      turnStarter:
        await import('../../../../../core-daemon/src/chat-turn-starter'),
      operations: await import('@canopy/core-runtime/node/operations/daemon'),
      runtime: await import('@canopy/core-runtime'),
      control: await import('@canopy/core-runtime/node'),
      mainHosted:
        await import('../../../../../core-daemon/src/chat-turn-main-hosted'),
      keptSessions:
        await import('../../../../../core-daemon/src/agent-claude-kept-sessions'),
      secretTools:
        await import('../../../../../core-daemon/src/agent-secret-turn-tools'),
    };
  });
  if (!loaded) throw new Error('Expected the daemon modules');
  return loaded;
}

async function loadUnstarted(
  run: (
    modules: Pick<typeof DaemonUnstartedModule, 'endUnstartedTurn'> &
      Pick<typeof DaemonPortsModule, 'ChatTurnLaunchAttemptsView'>,
  ) => Promise<void>,
): Promise<void> {
  const { endUnstartedTurn } =
    await import('../../../../../core-daemon/src/chat-unstarted-turn');
  const { ChatTurnLaunchAttemptsView } =
    await import('../../../../../core-daemon/src/chat-host-ports');
  await run({ endUnstartedTurn, ChatTurnLaunchAttemptsView });
}

const CHAT_ID = 'chat-host-send';
export const HOST_SEND_CHAT = { ...SCOPE, chatId: CHAT_ID };

export const featureCaller = (feature: string): CanopyCallerDescriptor => ({
  principalId: 'local-desktop-user',
  clientInstanceId: `desktop-main:${feature}`,
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.write'],
});

export const WINDOW_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:7',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};

function mainContext(
  caller: CanopyCallerDescriptor,
  idempotencyKey: string,
): CanopyHandlerContext {
  return {
    requestId: `main-${idempotencyKey}`,
    caller,
    metadata: { idempotencyKey },
    signal: new AbortController().signal,
  };
}

function daemonContext(
  commandId: string,
  provenPeer: boolean,
): CanopyHandlerContext {
  return {
    requestId: `req-${commandId}`,
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: provenPeer ? 'electron-main-peer' : 'remote-wire',
      authorityId: 'daemon',
      interfaceKind: 'desktop',
      grants: provenPeer
        ? ['core.chat.write', PROVEN_PEER_GRANT]
        : ['core.chat.write'],
    },
    metadata: { idempotencyKey: commandId },
    signal: new AbortController().signal,
  };
}

type Handler = (params: unknown, context: unknown) => Promise<unknown>;

type AttestRequest = Extract<
  WorkerAgentHostActionRequest,
  { kind: 'owner.turnCredential.attest' }
>;

type AttemptsOptions = Parameters<
  typeof DaemonLaunchModule.createDaemonChatTurnAttempts
>[0];

export interface HarnessCowork {
  readonly inProject?: true;
  readonly toolsOnPorts: NonNullable<AttemptsOptions['toolsOnPorts']>;
  readonly facts: Pick<
    NonNullable<AttemptsOptions['facts']>,
    'noSecrets' | 'ambient'
  >;
  readonly wholeTurnLimit: DaemonHandoffModule.DaemonChatTurnHandoffsOptions['wholeTurnLimit'];
}

interface HarnessPayer {
  readonly preferences: DaemonFactsModule.DaemonChatTurnFactPreferences & {
    aiCreditsRoutingMode: 'off' | 'on' | 'on-quota';
  };
  readonly now: () => number;
  readonly asked: string[];
  readonly vouch?: (
    request: AttestRequest,
  ) => WorkerAgentHostResult | Promise<WorkerAgentHostResult>;
}
type HostedFacts = Awaited<
  ReturnType<ReturnType<typeof DaemonFactsModule.createDaemonHostedClaudeFacts>>
>;

export interface Harness {
  readonly attempt: (messageId: string) => Promise<unknown>;
  readonly route: (
    req: ChatSendMessageRequest,
    options?: {
      readonly caller?: CanopyCallerDescriptor;
      readonly trusted?: TrustedHostSend;
      readonly localComposer?: LocalComposerPress;
      readonly afterSend?: () => void;
      readonly beforeLaunch?: () => Promise<unknown>;
    },
  ) => Promise<unknown>;
  readonly automation: (
    req: ChatSendMessageRequest,
    options?: {
      readonly afterSend?: () => void;
      readonly beforeLaunch?: () => Promise<unknown>;
      readonly beforeCommit?: () => void;
      readonly savedApprovalMode?: 'ask' | 'auto';
      readonly executionContext?: string;
      readonly watch?: AutomationRunSendWatch;
      readonly checksChat?: true;
    },
  ) => Promise<void>;
  readonly usageResume: (
    req: ChatSendMessageRequest,
    trusted?: boolean,
    beforeLaunch?: () => Promise<unknown>,
  ) => Promise<boolean>;
  readonly leaveWaitingResume: <T>(send: () => Promise<T>) => Promise<T>;
  readonly patchTab: (patch: Record<string, unknown>) => Promise<unknown>;
  readonly hosted: (run: WorkerAgentTurnRunParams) => Promise<HostedFacts>;
  readonly dispatch: (
    params: Record<string, unknown>,
    caller: CanopyCallerDescriptor,
  ) => Promise<unknown>;
  readonly repository: NonNullable<ReturnType<DaemonChatHost['repository']>>;
  readonly setRunning: (running: boolean) => Promise<void>;
  readonly launchQueued: (messageId: string) => Promise<unknown>;
  readonly restart: () => Promise<void>;
  readonly finish: (messageId: string) => void;
  readonly holdHandOvers: (held: boolean) => void;
  readonly returnTaken: () => Promise<void>;
  readonly emit: (
    messageId: string,
    payloads: readonly Record<string, unknown>[],
  ) => Promise<void>;
  readonly settled: () => Promise<void>;
  readonly call: (
    name: string,
    params: unknown,
    provenPeer: boolean,
    clientInstanceId?: string,
  ) => Promise<unknown>;
  readonly asDesktop: (name: string, params: unknown) => Promise<unknown>;
  readonly binds: Parameters<DaemonAgentWorker['bindTurn']>[];
  readonly boundWithoutSecrets: readonly string[];
  readonly consumed: readonly string[];
  readonly keptClaude: ReturnType<
    typeof DaemonKeptSessionsModule.daemonClaudeKeptSessions
  >;
  readonly afterBind: (work: (() => Promise<unknown>) | undefined) => void;
  readonly revision: () => Promise<number>;
  readonly message: (id: string) => Promise<Record<string, unknown> | null>;
  readonly save: (
    messages: readonly PersistedChatMessage[],
  ) => Promise<unknown>;
  readonly starter: (
    messageId: string,
  ) => Promise<DaemonTurnStarterModule.DaemonTurnStarter>;
  readonly stored: () => Promise<{
    readonly all: string;
    readonly queued: readonly string[];
  }>;
  readonly leased: (
    name: string,
    params: Record<string, unknown>,
  ) => Promise<unknown>;
  readonly schemaRevisions: ReadonlyMap<string, number>;
  readonly setPaired: (paired: boolean) => void;
  readonly worktree: string;
  readonly attachments: string;
  readonly dataRoot: string;
  readonly openChanges: DaemonChatEventsSession['open'];
  readonly folder: { readonly rootId: string; readonly path: string };
  readonly connect: (
    createClient: typeof createCanopyClient,
  ) => ReturnType<typeof createCanopyClient>;
}

const WIRE_AUTH = { secret: 'host-send', dataRootHash: 'c'.repeat(64) };
const WIRE_INSTRUCTIONS = [
  'core.chat.message.send',
  'core.chat.turn.launch',
] as const;

function byteStream(wire: Duplex): PlatformByteStream {
  const ended = new AbortController();
  wire.once('close', () => ended.abort());
  const chunks = wire[Symbol.asyncIterator]();
  return {
    signal: ended.signal,
    read: async () => {
      try {
        const next = await chunks.next();
        return next.done ? null : (next.value as Uint8Array);
      } catch {
        return null;
      }
    },
    write: (bytes) =>
      new Promise((resolve, reject) => {
        wire.write(bytes, (error) => (error ? reject(error) : resolve()));
      }),
    close: () => {
      wire.destroy();
      return Promise.resolve();
    },
  };
}

let auditService: ObservabilityService | undefined;

export async function withHostSendHarness(
  run: (harness: Harness) => Promise<void>,
  options: {
    readonly providerType?: 'claude' | 'codex';
    readonly billing?: () => DaemonFactsModule.DaemonChatTurnFactPreferences;
    readonly activePlanInstruction?: DaemonHandoffModule.DaemonChatTurnHandoffsOptions['activePlanInstruction'];
    readonly ownLogin?: boolean;
    readonly pausedOn?: string;
    readonly mainHosted?: boolean;
    readonly raiseToApp?: MainHostedRaise;
    readonly payer?: HarnessPayer;
    readonly appConnections?: true;
    readonly stoppable?: true;
    readonly savesRunEnds?: true;
    readonly workOwner?: () => 'personal' | 'unknown';
    readonly cowork?: (daemon: {
      readonly dataRoot: string;
      readonly getRepository: () => ReturnType<DaemonChatHost['repository']>;
    }) => HarnessCowork;
  } = {},
): Promise<void> {
  const { workOwner } = options;
  const { payer, billing, mainHosted = false } = options;
  const providerType = options.providerType ?? (payer ? 'claude' : 'codex');
  const dataRoot = await realpath(
    await mkdtemp(join(tmpdir(), 'canopy-host-send-')),
  );
  const worktree = join(dataRoot, 'wt-host-send');
  const attachments = join(dataRoot, 'attachments-host-send');
  await mkdir(worktree, { recursive: true });
  await mkdir(attachments, { recursive: true });
  const daemon = await loadDaemon();
  const { composeDaemonChatHost, DAEMON_CHAT_HOST_SEAMS } = daemon.chatHost;
  const { createDaemonChatTurnEnd } = daemon.messaging;
  const { createDaemonChatTurnAttempts } = daemon.launch;
  const { createDaemonChatTurnHandoffs } = daemon.handoff;
  const { daemonChatTurnParking } = daemon.ownership;
  const { installDaemonWorktreeRowSource } = daemon.rows;
  const { createDaemonOperationService } = daemon.operations;
  await seedWorkspace(dataRoot);
  if (options.ownLogin)
    await writeFile(
      join(dataRoot, 'account-proxy-chat-pins.json'),
      JSON.stringify({
        version: 1,
        pins: {},
        direct: {
          [`${SCOPE.projectId}/${SCOPE.worktreeId}/${CHAT_ID}`]: {
            harness: 'claude',
            chosenAt: 1,
          },
        },
      }),
    );
  const binds: Parameters<DaemonAgentWorker['bindTurn']>[] = [];
  const ends = new Map<string, () => void>();
  const stops = new Map<string, () => void>();
  let holdsHandOver = false;
  let composed: DaemonChatTurnAttempts | undefined;
  let auditImport: DaemonChatTurnAuditImport | undefined;
  const imports: Promise<boolean>[] = [];
  const started: { host?: DaemonChatHost } = {};
  const cowork = options.cowork?.({
    dataRoot,
    getRepository: () => started.host?.repository(),
  });
  const cwdRootId =
    cowork && !cowork.inProject ? COWORK_WORKSPACE_FILE_ROOT_ID : 'root-a';
  const turnAudit = daemon.turnAudit.createDaemonChatTurnAudit({
    dataRoot,
    ownership: ALL_DAEMON_ROWS,
    getRepository: () => started.host?.repository(),
    journal: () =>
      ({
        append: ({ payload }: { payload: { phase: string } }) => {
          if (payload.phase === 'ended' && auditImport)
            imports.push(auditImport.sync());
        },
      }) as never,
  });
  const auditCall = async (
    name: 'list' | 'frames' | 'ack',
    params: object,
  ): Promise<never> => {
    const { queries, instructions } = turnAudit.module.handlers;
    const handlers = { ...queries, ...instructions } as Record<
      string,
      Handler | undefined
    >;
    const context = daemonContext(`audit-${name}`, true);
    return (await handlers[`core.chat.turn.run.audit.${name}`]?.(params, {
      ...context,
      caller: { ...context.caller, dispatchTagPrincipal: 'local-desktop' },
    })) as never;
  };
  if (auditService)
    auditImport = createDaemonChatTurnAuditImport({
      calls: {
        list: () => auditCall('list', {}),
        frames: (turnRunId, after) => auditCall('frames', { turnRunId, after }),
        ack: (turnRunId) => auditCall('ack', { turnRunIds: [turnRunId] }),
      },
      observability: () => Observability.getObservabilityService(),
      worktreeExists: () => Promise.resolve(true),
      chatFacts: ({ userMessageId }) =>
        Promise.resolve({
          originalUserText: `Prompt ${userMessageId ?? ''}`,
          isStandalone: false,
        }),
    });
  let paired = true;
  const fileRoots = {
    resolveFileRoot: (_scope: unknown, id: string): string | null =>
      id === cwdRootId ? worktree : null,
    resolveAttachmentsRoot: (): Promise<string> => Promise.resolve(attachments),
  };
  const credentials =
    payer &&
    daemon.credentials.createDaemonTurnCredentials({
      owner: {
        readsTurnBilling: () => true,
        onOwnerLost: () => (): void => undefined,
        raise: (request) => {
          if (request.kind !== 'owner.turnCredential.attest')
            return Promise.resolve({ status: 'turnCredential.released' });
          const { binding } = request;
          payer.asked.push(binding.route);
          if (payer.vouch) return Promise.resolve(payer.vouch(request));
          if (
            binding.route === 'native' &&
            payer.preferences.aiCreditsRoutingMode === 'on' &&
            request.subscriptionBillingOverride !== true
          )
            return Promise.resolve({
              status: 'failure',
              message:
                'The desktop sees a different billing route for this turn.',
              reason: 'credits_apply',
            });
          return Promise.resolve({
            status: 'turnCredential.attested',
            attestation: {
              attestationId: randomUUID(),
              binding,
              profile: 'default',
              ...(binding.route === 'aiCredits' && {
                claudeRouting: {
                  route: 'ai_credits',
                  quota: 'clear',
                  userCredential: false,
                  nativeAccountChangedAtMs: null,
                  modAdmission: false,
                  modSurface: false,
                },
                lease: {
                  leaseId: randomUUID(),
                  envOverride: {
                    ANTHROPIC_BASE_URL: `http://127.0.0.1:41234/codex-gateway/${'e'.repeat(48)}`,
                    ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
                    ANTHROPIC_API_KEY: '',
                  },
                },
              }),
            },
          });
        },
      },
    });
  type PayerFacts = DaemonFactsModule.DaemonChatTurnFactsOptions;
  const payerFacts = credentials && {
    dataRoot,
    environment: (): NodeJS.ProcessEnv => ({}),
    getRepository: (): ReturnType<PayerFacts['getRepository']> =>
      started.host?.repository(),
    preferences: (): ReturnType<PayerFacts['preferences']> =>
      Promise.resolve({ ...payer.preferences }),
    providerAuth: (): undefined => undefined,
    credentials: (): ReturnType<NonNullable<PayerFacts['credentials']>> =>
      credentials,
    now: payer.now,
  };
  const consumed: string[] = [];
  const boundWithoutSecrets: string[] = [];
  let bound: (() => Promise<unknown>) | undefined;
  const worker: Pick<DaemonAgentWorker, 'bindTurn'> = {
    bindTurn: async (...args): ReturnType<DaemonAgentWorker['bindTurn']> => {
      binds.push(args);
      if (daemon.secretTools.runsWithoutSecrets(args[0].turnRunId))
        boundWithoutSecrets.push(args[0].turnId);
      if (holdsHandOver) return new Promise(() => undefined);
      await bound?.();
      return {
        consume: () => {
          consumed.push(args[0].turnId);
          return Promise.resolve('accepted' as const);
        },
        revoke: () => {
          stops.get(args[0].turnRunId)?.();
          return { consumed: false };
        },
        result: new Promise((done) => {
          stops.set(args[0].turnRunId, () =>
            done({
              turnRunId: args[0].turnRunId,
              status: 'cancelled',
              eventCount: 0,
            }),
          );
          ends.set(args[0].turnId, () =>
            done({
              turnRunId: args[0].turnRunId,
              status: 'completed',
              eventCount: 0,
            }),
          );
        }),
      };
    },
  };
  const openHandoffs = (): ReturnType<typeof createDaemonChatTurnHandoffs> =>
    createDaemonChatTurnHandoffs({
      activePlanInstruction: options.activePlanInstruction,
      audit: turnAudit.audit,
      worker: () =>
        credentials ? credentials.wrap(worker as DaemonAgentWorker) : worker,
      chatStateRevision: () => 0,
      ...(cowork && { wholeTurnLimit: cowork.wholeTurnLimit }),
    });
  let handoffs = openHandoffs();
  const releaseRows = installDaemonWorktreeRowSource(dataRoot);
  const openOperations = (): ReturnType<typeof createDaemonOperationService> =>
    createDaemonOperationService({ dataRoot, ownership: LEDGER_DAEMON_ROWS });
  let ops = openOperations();
  const compose = (): DaemonChatHost =>
    composeDaemonChatHost(
      {
        canonicalDataRoot: dataRoot,
        ownership: ALL_DAEMON_ROWS,
        operations: ops,
      },
      {
        ...DAEMON_CHAT_HOST_SEAMS,
        repositoryOptions: { now: () => NOW },
        ...(mainHosted && { fileRoots }),
        ...(cowork && { copilotTurn: cowork.toolsOnPorts.copilotTurn }),
        turnAttemptsFrom: ({
          getRepository,
          ownership,
          getTurns,
          chatScopeWithoutWorktreeRows,
        }): DaemonChatTurnAttempts =>
          (composed = createDaemonChatTurnAttempts({
            getRepository,
            chatScopeWithoutWorktreeRows,
            ...(mainHosted && {
              mainHosted: daemon.mainHosted.createDaemonChatMainHosted({
                ownership,
                getRepository,
                foreground: handoffs.foreground(ownership),
                settleRun: (run, outcome, reason, restart) =>
                  composed?.settleRun(run, outcome, reason, restart) ??
                  Promise.resolve('not_found'),
                checkRemotePairing: () => Promise.resolve(paired),
                pairingStatus: () =>
                  Promise.resolve(paired ? 'paired' : 'revoked'),
                leaseActive: () => true,
                toolsNamespace: 'canopy',
                ...(options.raiseToApp && {
                  controls: { getTurns, raise: options.raiseToApp },
                }),
                offersServed: true,
              }),
            }),
            ...daemonChatTurnParking(ownership),
            modelPolicy: () => Promise.resolve('allowed'),
            ...(workOwner && {
              isolatedOwnerFromRecords: true,
              workOwnership: () => Promise.resolve({ kind: workOwner() }),
            }),
            modelDefault: (): Promise<string> =>
              Promise.resolve('main-default-model'),
            endTurn: createDaemonChatTurnEnd(() => NOW),
            facts: {
              noSecrets: ({ attemptRef }) =>
                Promise.resolve({
                  attemptRef,
                  current: 'absent',
                  allChats: 'absent',
                  files: 'absent',
                  ambient: 'absent',
                }),
              ambient: ({ attemptRef }) =>
                Promise.resolve({ attemptRef, ambientTurn: 'no' }),
              credential: ({ attemptRef }) =>
                Promise.resolve({
                  attemptRef,
                  defaultProfile: true,
                  equivalentCredentials: true,
                  ...(options.pausedOn && {
                    signedInAs: providerType + ':' + options.pausedOn,
                    attestedBilling: {
                      route: 'native' as const,
                      holds: (): Promise<'holds'> => Promise.resolve('holds'),
                      discard: (): void => undefined,
                    },
                  }),
                }),
              ...(billing && {
                claudeBilling: daemon.facts.createDaemonChatTurnFacts({
                  dataRoot,
                  environment: () => ({}),
                  getRepository,
                  preferences: () => Promise.resolve(billing()),
                  providerAuth: () => undefined,
                }).claudeBilling,
              }),
              ...(payerFacts && {
                credential:
                  daemon.facts.createDaemonChatTurnFacts(payerFacts).credential,
              }),
              ...cowork?.facts,
            },
            ...(cowork && { toolsOnPorts: cowork.toolsOnPorts }),
            fileRoots,
            handoff: handoffs.handoff({
              getRepository,
              ownership,
              getTurns,
              ...(options.savesRunEnds && {
                settleRun: (run, outcome) =>
                  composed?.settleRun(run, outcome) ??
                  Promise.resolve('not_found'),
              }),
            }),
            foregroundBlocker: handoffs.foreground(ownership).blocker,
            ...(options.stoppable && {
              providerStop: {
                held: (run: string): boolean => handoffs.holdsRun(run),
                revoke: (run: string, cause?: 'unrecorded'): void => {
                  handoffs.stopRun(run, cause);
                },
              },
            }),
          })),
      },
    );
  let host = compose();
  started.host = host;
  const handler = (name: string): Handler => {
    const found = host.modules
      ?.map(
        (candidate) =>
          (
            {
              ...candidate.handlers.queries,
              ...candidate.handlers.instructions,
            } as Record<string, Handler | undefined>
          )[name],
      )
      .find((each) => each !== undefined);
    if (!found) throw new Error(`No handler for ${name}`);
    return found;
  };
  const hostRevisions = (): Map<string, number> =>
    new Map(
      (host.modules ?? []).flatMap((module) =>
        Object.entries(
          (module as { schemaRevisions?: Record<string, number> })
            .schemaRevisions ?? {},
        ),
      ),
    );
  const signal = new AbortController().signal;
  const wires: (() => Promise<unknown>)[] = [];
  let leavesWaitingResume = false;
  const withUnsavedFeature = (
    params: Parameters<DaemonChatMessagingWrites['send']>[0],
  ): typeof params =>
    leavesWaitingResume && params.hostSend?.feature === 'usage-resume'
      ? { ...params, hostSend: { ...params.hostSend, feature: 'bot-resume' } }
      : params;
  const grantedSends: DaemonChatMessagingWrites = {
    send: (params, attempt, _signal, metadata) => {
      attempt.markReached();
      attempt.markDispatched();
      return handler('core.chat.message.send')(
        withUnsavedFeature(params),
        daemonContext(metadata?.idempotencyKey ?? params.commandId, true),
      ) as never;
    },
  };
  const messaging = routeChatMessagingInstructions(
    {
      'core.chat.message.send': () =>
        Promise.reject(new Error('The in-process send must not run')),
    },
    (_scope, work) => work(),
    {
      route: () => 'daemon',
      platform: () => 'win32',
      ...(!options.appConnections && { daemon: grantedSends }),
    },
  );
  const connections = options.appConnections
    ? jest
        .spyOn(chatSession, 'openDaemonChatSession')
        .mockImplementation((_client, grants) =>
          Promise.resolve({
            manifest: { has: () => true, schemaRevisions: new Map() },
            instruction: (
              name: string,
              params: object,
              sent?: { metadata?: { idempotencyKey?: string } },
            ) => {
              const key = sent?.metadata?.idempotencyKey ?? name;
              const context = daemonContext(key, false);
              return handler(name)(params, {
                ...context,
                caller: { ...context.caller, grants },
              });
            },
          } as never),
        )
    : undefined;
  try {
    await host.service.start?.(signal);
    const openRepository = (): NonNullable<
      ReturnType<DaemonChatHost['repository']>
    > => {
      const opened = host.repository();
      if (!opened) throw new Error('Expected a repository');
      return opened;
    };
    let repository = openRepository();
    await repository.transact(
      SCOPE,
      [
        {
          type: 'tab.created',
          tab: {
            id: CHAT_ID,
            title: 'Host send chat',
            createdAt: '2026-12-21T00:00:00.000Z',
            messages: [],
            providerType,
          },
        },
      ],
      { source: 'automation', mutationId: 'seed-host-send' },
    );
    const { appConnections } = options;
    const grantedLaunches = (
      beforeLaunch?: () => Promise<unknown>,
    ): DaemonChatTurnLaunchWrites => ({
      launch: async (params, attempt, _signal, metadata) => {
        await beforeLaunch?.();
        attempt.markDispatched();
        return handler('core.chat.turn.launch')(
          params,
          daemonContext(
            metadata?.idempotencyKey ?? params.launchRequestId,
            true,
          ),
        ) as never;
      },
    });
    const sends = (options: {
      readonly afterSend?: () => void;
      readonly beforeLaunch?: () => Promise<unknown>;
    }): Omit<Parameters<typeof routeChatSendToDaemon>[1], 'caller'> => ({
      send: async (params, { caller, metadata }) => {
        const sent = await messaging['core.chat.message.send'](
          params,
          mainContext(caller, metadata.idempotencyKey),
        );
        options.afterSend?.();
        return sent as never;
      },
      findWorkerRoot: () => Promise.resolve({ id: cwdRootId }),
      resolveCwd: () => worktree,
      approvalRevision: () => 0,
      route: () => 'daemon',
      platform: () => 'win32',
      activePlanReady: () => Promise.resolve(true),
      servesBilling: () => Promise.resolve(payer !== undefined),
      stop: (params, attempt) => {
        attempt.markReached();
        attempt.markDispatched();
        return handler('core.chat.turn.cancel')(
          params,
          daemonContext(`stop-${params.chatId}`, true),
        ) as never;
      },
      ...(!appConnections && {
        writes: grantedLaunches(options.beforeLaunch),
        endUnstarted: async (target) => {
          const session = jest
            .spyOn(chatSession, 'openDaemonChatSession')
            .mockResolvedValue({
              manifest: { schemaRevisions: hostRevisions() },
              instruction: (name: string, params: unknown) => {
                const context = daemonContext(name, true);
                return handler(name)(params, {
                  ...context,
                  caller: {
                    ...context.caller,
                    grants: ['core.chat.write', 'core.chat.ingest'],
                  },
                });
              },
            } as never);
          try {
            return await endUnstartedSendWithOutcome(target);
          } finally {
            session.mockRestore();
          }
        },
      }),
    });
    await run({
      dispatch: async (params, caller) =>
        await messaging['core.chat.message.send'](
          params as never,
          mainContext(caller, String(params.commandId)),
        ),
      get repository() {
        return repository;
      },
      setRunning: async (running) => {
        await repository.transactWith(
          SCOPE,
          (current) => [
            {
              type: 'runtime.patched',
              chatId: CHAT_ID,
              runtime: {
                ...(current.runtimeByChatId[CHAT_ID] ?? {
                  queuedMessageIds: [],
                }),
                status: running ? 'streaming' : 'idle',
                ...(running
                  ? {
                      activeTurn: {
                        userMessageId: 'msg-running',
                        startedAt: NOW,
                      },
                    }
                  : { activeTurn: undefined }),
              },
            },
          ],
          { source: 'automation', chatIds: [CHAT_ID] },
        );
      },
      restart: async () => {
        await host.service.stop?.[5]?.(signal);
        ops.close();
        ops = openOperations();
        handoffs = openHandoffs();
        host = compose();
        started.host = host;
        await host.service.start?.(signal);
        repository = openRepository();
      },
      returnTaken: async () => {
        await composed?.returnInterrupted?.(SCOPE);
      },
      holdHandOvers: (held) => {
        holdsHandOver = held;
      },
      finish: (messageId) => {
        ends.get(messageId)?.();
      },
      emit: async (messageId, payloads) => {
        const bind = binds.find(([params]) => params.turnId === messageId);
        if (!bind) throw new Error(`Expected a run for ${messageId}`);
        for (const [index, payload] of payloads.entries())
          await bind[3]({
            kind: 'transcript',
            turnRunId: bind[0].turnRunId,
            sequence: index + 1,
            format: 'canopy.chat-event.v1',
            terminal: index === payloads.length - 1,
            payload,
          } as never);
      },
      settled: async () => {
        for (let tries = 0; handoffs.leases() > 0; tries += 1) {
          if (tries === 1_000) throw new Error('Expected every run to end');
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
        }
        await turnAudit.module.services?.[0]?.stop?.[6]?.(signal);
        await Promise.all(imports);
      },
      launchQueued: async (messageId) => {
        const record = new daemon.ports.ChatTurnLaunchAttemptsView(
          await repository.getTurnLaunchAttempts(SCOPE),
          0,
        ).forMessage(CHAT_ID, messageId);
        if (!record?.queueEntryId || !composed)
          throw new Error(`Expected a parked row for ${messageId}`);
        return composed.launchQueued(
          {
            scope: SCOPE,
            chatId: CHAT_ID,
            messageId,
            eventNamespace: 'initial',
            admissionGeneration: record.admissionGeneration,
          },
          record.queueEntryId,
        );
      },
      binds,
      boundWithoutSecrets,
      consumed,
      keptClaude: daemon.keptSessions.daemonClaudeKeptSessions(),
      afterBind: (work) => {
        bound = work;
      },
      route: (req, options = {}) =>
        routeChatSendToDaemon(req, {
          ...sends(options),
          caller: () => options.caller ?? featureCaller('usage-resume'),
          ...(options.trusted ? { trustedHostSend: options.trusted } : {}),
          ...(options.localComposer && {
            localComposer: options.localComposer,
          }),
        }),
      automation: (
        req,
        {
          afterSend,
          beforeLaunch,
          beforeCommit,
          savedApprovalMode,
          executionContext = 'personal',
          watch,
          checksChat,
        } = {},
      ) =>
        createDaemonAutomationRunSend({
          ...sends({ afterSend, beforeLaunch }),
          ...(checksChat && { route: undefined }),
          hasRuntime: () => true,
        })({
          request: req,
          run: {
            scheduleId: 'schedule-1',
            automationName: 'Morning report',
            executionContext,
          },
          savedApprovalMode: savedApprovalMode ?? 'auto',
          beforeCommit,
          watch,
        }),
      call: (name, params, provenPeer, clientInstanceId) => {
        const context = daemonContext(
          (params as { commandId?: string }).commandId ?? name,
          provenPeer,
        );
        return handler(name)(params, {
          ...context,
          caller: {
            ...context.caller,
            ...(clientInstanceId && { clientInstanceId }),
          },
        });
      },
      asDesktop: (name, params) => {
        const context = daemonContext(name, true);
        return handler(name)(params, {
          ...context,
          caller: {
            ...context.caller,
            dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
          },
        });
      },
      usageResume: async (req, trusted = true, beforeLaunch) => {
        const hostedSettings =
          await import('../daemon-chat-hosted-turn-settings');
        const owner = await import('../electron-daemon-owner');
        const auth = await import('../../auth/provider-auth-state');
        const keys = await import('../../agents/user-supplied-credential');
        const signIn = options.pausedOn
          ? [
              jest
                .spyOn(
                  auth,
                  providerType === 'claude'
                    ? 'getCachedClaudeAuthStatusObserved'
                    : 'getCachedCodexAuthStatusObserved',
                )
                .mockResolvedValue({
                  authenticated: true,
                  accountEmail: options.pausedOn,
                  accountKind: 'subscription',
                  accountLabel: null,
                  detail: null,
                  error: null,
                }),
              jest
                .spyOn(keys, 'hasUserSuppliedProviderCredential')
                .mockReturnValue(false),
            ]
          : [];
        const payerNow = jest
          .spyOn(owner, 'chatTurnPayer')
          .mockResolvedValue('subscription');
        const read = hostedSettings.readHostedTurnSettings;
        const settings = jest
          .spyOn(hostedSettings, 'readHostedTurnSettings')
          .mockImplementation((target, asked) =>
            read(target, {
              ...asked,
              route: () => 'daemon',
              session: () =>
                Promise.resolve({
                  manifest: { schemaRevisions: hostRevisions() },
                  query: (name: string, params: unknown) => {
                    const context = daemonContext(name, true);
                    return handler(name)(params, {
                      ...context,
                      caller: {
                        ...context.caller,
                        dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
                      },
                    });
                  },
                } as never),
            }),
          );
        try {
          return await createDaemonHostChatSend({
            ...sends({ ...(beforeLaunch && { beforeLaunch }) }),
            readTranscript: async (scope) =>
              CoreChatTranscriptPageResultSchema.parse(
                await handler('core.chat.transcript.page')(
                  { scope },
                  daemonContext('read-transcript', true),
                ),
              ),
            hasRuntime: () => true,
          })(
            trusted ? asOwnUsageResume(req, options.pausedOn) : req,
            'usage-resume',
            'local',
          );
        } finally {
          settings.mockRestore();
          payerNow.mockRestore();
          for (const spy of signIn) spy.mockRestore();
        }
      },
      leaveWaitingResume: async (send) => {
        leavesWaitingResume = true;
        try {
          return await send();
        } finally {
          leavesWaitingResume = false;
        }
      },
      patchTab: (patch) =>
        repository.transact(
          SCOPE,
          [{ type: 'tab.metadata_patched', tabId: CHAT_ID, patch }],
          { source: 'automation', chatIds: [CHAT_ID] },
        ),
      hosted: (params) => {
        if (!payerFacts) throw new Error('Expected a payer');
        return daemon.facts.createDaemonHostedClaudeFacts({
          ...payerFacts,
          nativeModel: () => true,
        })(params, { cwdRootId: 'root-a' });
      },
      revision: () => repository.getRevision(SCOPE),
      attempt: async (messageId) =>
        new daemon.ports.ChatTurnLaunchAttemptsView(
          await repository.getTurnLaunchAttempts(SCOPE),
          0,
        ).forMessage(CHAT_ID, messageId),
      message: async (id) => {
        const state = await repository.getState(SCOPE, { chatIds: [CHAT_ID] });
        const tab = state.tabsFile.tabs.find((each) => each.id === CHAT_ID);
        const found = tab?.messages.find((each) => each.id === id);
        return found ? { ...found } : null;
      },
      save: (messages) =>
        repository.transact(
          SCOPE,
          messages.map((message) => ({
            type: 'message.upserted' as const,
            chatId: CHAT_ID,
            message,
          })),
          { source: 'automation', chatIds: [CHAT_ID] },
        ),
      starter: async (messageId) => {
        const state = await repository.getState(SCOPE, { chatIds: [CHAT_ID] });
        return daemon.turnStarter.chatTurnStarter(
          state.tabsFile.tabs.find(({ id }) => id === CHAT_ID),
          messageId,
        );
      },
      stored: async () => {
        const state = await repository.getState(SCOPE, { chatIds: [CHAT_ID] });
        return {
          all: JSON.stringify(state),
          queued: (state.runtimeByChatId[CHAT_ID]?.queuedMessages ?? []).map(
            ({ request: { userMessageId } }) => userMessageId,
          ),
        };
      },
      leased: async (name, params) => {
        const key =
          (params._meta as { idempotencyKey?: string } | undefined)
            ?.idempotencyKey ?? name;
        try {
          return await handler(name)(params, {
            ...daemonContext(key, true),
            caller: {
              ...daemonContext(key, true).caller,
              grants: [
                'core.chat.write',
                'core.chat.ingest',
                PROVEN_PEER_GRANT,
              ],
            },
            lease: { leaseId: 'main-lease' },
          });
        } catch (error) {
          throw await asTheAppReceives(error);
        }
      },
      schemaRevisions: hostRevisions(),
      setPaired: (next) => {
        paired = next;
      },
      worktree,
      attachments,
      dataRoot,
      openChanges: async (params, { onFrame }, attempt) => {
        let sequence = 0;
        attempt.markReached();
        const stream = host.modules
          ?.map(
            ({ handlers }) =>
              (handlers.streams as Record<string, unknown>)['core.chat.events'],
          )
          .find((found) => found !== undefined) as (
          asked: unknown,
          context: unknown,
          sink: unknown,
        ) => Promise<() => void>;
        const close = await stream(
          params,
          {
            ...daemonContext('changes', true),
            caller: {
              ...daemonContext('changes', true).caller,
              grants: ['core.chat.read'],
            },
          },
          {
            emit: (item: unknown) => {
              sequence += 1;
              const cursor = { daemonEpoch: 'changes', sequence };
              onFrame({ kind: 'item', cursor, item } as never);
              return cursor;
            },
            emitAt: () => null,
            end: () => undefined,
            endAt: () => undefined,
          },
        );
        return { close };
      },
      folder: { rootId: cwdRootId, path: worktree },
      connect: async (createClient) => {
        const [near, far] = duplexPair();
        const definitions = {
          queries: {},
          instructions: Object.fromEntries(
            WIRE_INSTRUCTIONS.map((name) => [
              name,
              CORE_INSTRUCTION_DEFINITIONS[name],
            ]),
          ),
          streams: {},
        };
        const revisions = hostRevisions();
        const runtime = daemon.runtime.createRuntimeProfileGraph({
          profile: 'core',
          identity: {
            runtimeId: 'host-send',
            hostId: 'local',
            authorityId: 'daemon',
          },
          modules: [
            {
              name: 'host-send',
              plane: 'core',
              definitions,
              handlers: {
                queries: {},
                instructions: Object.fromEntries(
                  WIRE_INSTRUCTIONS.map((name) => [name, handler(name)]),
                ),
                streams: {},
              },
              schemaRevisions: Object.fromEntries(
                WIRE_INSTRUCTIONS.map((name) => [
                  name,
                  revisions.get(name) ?? 1,
                ]),
              ),
            },
          ],
          principalFor: () => 'interface',
          phaseDeadlineMs: 5_000,
        });
        await runtime.start();
        const { caller } = daemonContext('wire', true);
        const session = daemon.control.serveCanopyControlStream({
          stream: byteStream(far),
          auth: WIRE_AUTH,
          caller: {
            ...caller,
            grants: [...caller.grants, 'core.runtime.read'],
          },
          dispatcher: runtime.dispatcher,
          operations: runtime.operations,
          obligations: { hold: () => (): void => undefined },
          buildVersion: '0.0.0-test',
        });
        const client = await createClient({
          connection: await createCanopyFramedConnection(near, {
            role: 'client',
            auth: WIRE_AUTH,
          }),
          clientName: 'host-send',
          clientVersion: '0.0.0-test',
          definitions,
        });
        wires.push(async () => {
          await client.close();
          await session.close();
          await runtime.shutdown('test');
        });
        return client;
      },
    });
  } finally {
    for (const close of wires) await close();
    connections?.mockRestore();
    await auditImport?.sync();
    const auditRecords = turnAudit.module.services?.[0];
    await auditRecords?.stop?.[3]?.(signal);
    await host.service.stop?.[5]?.(signal);
    await auditRecords?.stop?.[6]?.(signal);
    credentials?.close();
    ops.close();
    releaseRows();
    await rm(dataRoot, { recursive: true, force: true });
  }
}

export const request = (
  userMessageId: string,
  extra: Partial<ChatSendMessageRequest> = {},
): ChatSendMessageRequest => ({
  projectId: WORKSPACE_ID,
  worktreeId: WORKTREE_UUID,
  chatId: CHAT_ID,
  userMessageId,
  text: `Prompt ${userMessageId}`,
  providerType: 'codex',
  initiationSource: 'automation',
  ...extra,
});

export async function boundTurn(
  binds: Harness['binds'],
  messageId: string,
): Promise<WorkerAgentTurnRunParams> {
  for (let tries = 0; tries < 250; tries += 1) {
    const found = binds.find(([params]) => params.turnId === messageId);
    if (found) return found[0];
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Expected a launched turn for ${messageId}`);
}

async function refusal(promise: Promise<unknown>): Promise<{
  readonly kind: string;
  readonly message?: string;
  readonly details?: Record<string, unknown>;
}> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(CanopyOperationError);
  return (error as CanopyOperationError).payload as never;
}

export const press = (
  userMessageId: string,
  billing: ChatSendMessageRequest['billing'],
  extra: Partial<ChatSendMessageRequest> = {},
): ChatSendMessageRequest => ({
  projectId: WORKSPACE_ID,
  worktreeId: WORKTREE_UUID,
  chatId: CHAT_ID,
  userMessageId,
  text: `Prompt ${userMessageId}`,
  model: 'claude-native',
  approvalMode: 'ask',
  providerType: 'claude',
  deferredToolsAllowed: false,
  ...extra,
  ...(billing && { billing }),
});

function registerRouteChangeCases(): void {
  describe('CAN-9911: a message core-daemon has, sent again by the app after its reply was lost', () => {
    it.each([
      ['while its turn runs', true, false],
      ['after its turn ran, and core-daemon restarted', true, true],
      ['when only its save got through', false, false],
      [
        'when only its save got through, and core-daemon restarted',
        false,
        true,
      ],
    ] as const)(
      'never runs it a second time, nor calls it unsent, %s',
      async (_name, launches, restarts) => {
        await withHostSendHarness(
          async (harness) => {
            const { route, leased, binds, stored, schemaRevisions, restart } =
              harness;
            const sent = request('m-1', {
              initiationSource: 'user',
              deferredToolsAllowed: false,
              model: 'gpt-5.3-codex',
              approvalMode: 'ask',
            });
            const lost = new CanopyOutcomeUnknownError();
            const first = route(sent, {
              caller: WINDOW_CALLER,
              afterSend: () => {
                if (!launches) throw lost;
              },
            });
            if (launches) {
              await first;
              await boundTurn(binds, 'm-1');
            } else await expect(first).rejects.toBeInstanceOf(Error);
            const runs = launches ? 1 : 0;
            expect(binds).toHaveLength(runs);
            if (restarts) await restart();
            const { desktopPeer } =
              await import('../daemon-chat-main-hosted-peer');
            const { buildLaunchIntent } =
              await import('../daemon-chat-send-launch');
            const { openMainHostedTurn } =
              await import('../daemon-chat-provider-event-route');
            const outcome = await import('@canopy/core-client/outcome');
            const spies = [
              jest
                .spyOn(offerWire, 'takesMainHostedOffers', 'get')
                .mockReturnValue(true),
              jest.spyOn(desktopPeer, 'connect').mockResolvedValue({
                manifest: { schemaRevisions },
                instruction: leased,
              }),
              jest.spyOn(desktopPeer, 'intent').mockImplementation((again) =>
                buildLaunchIntent(
                  again,
                  { workspaceId: WORKSPACE_ID, worktreeId: WORKTREE_UUID },
                  {
                    findWorkerRoot: () => Promise.resolve({ id: 'root-a' }),
                    resolveCwd: () => '/tree',
                    approvalRevision: () => 0,
                  },
                ),
              ),
            ];
            try {
              const turn = openMainHostedTurn({
                projectId: WORKSPACE_ID,
                worktreeId: WORKTREE_UUID,
                chatId: CHAT_ID,
                userMessageId: 'm-1',
              });
              await expect(turn.open(sent)).rejects.toBeInstanceOf(
                outcome.CanopyOutcomeUnknownError,
              );
              await expect(turn.claim()).rejects.toBeInstanceOf(Error);
              expect(turn.isClaimed).toBe(false);
            } finally {
              for (const spy of spies) spy.mockRestore();
            }
            expect(binds).toHaveLength(runs);
            expect((await stored()).all.split('Prompt m-1')).toHaveLength(2);
          },
          { mainHosted: true },
        );
      },
      60_000,
    );
  });
}

function registerUnrecordedStarterCases(): void {
  describe('CAN-9911: what core-daemon learns about who started an agent message', () => {
    const BOT = 'bot_00000000000000000000000001';
    const PERSONAL = { kind: 'personal' } as const;
    const SAVED = [
      ['nothing', undefined, undefined, 'unknown', []],
      ['a list that could not be read', 'floor', undefined, 'unknown', []],
      ['an empty list', [], [], 'ordinary', []],
      ['one Bot', [BOT], [BOT], 'bot', [BOT]],
    ] as const;

    let botModes: jest.SpyInstance<boolean, []>;
    let savedOwner: jest.SpyInstance;
    beforeEach(async () => {
      botModes = jest.spyOn(
        await import('../../bots/bot-modes-rollout'),
        'isBotModesEnabled',
      );
      savedOwner = jest
        .spyOn(
          await import('../../lib/project-owner'),
          'resolveProjectSavedOwner',
        )
        .mockResolvedValue(PERSONAL);
    });
    afterEach(() => {
      botModes.mockRestore();
      savedOwner.mockRestore();
    });

    const senderOf: Record<
      'a schedule' | 'a workflow',
      (saved: StoredBotModeOrigins | undefined) => Promise<PipelineSenderSource>
    > = {
      'a schedule': async (saved) => {
        const { automationSendCaller } =
          await import('../../automations/automation-send');
        const { source } = await automationSendCaller(
          {
            id: 'schedule-1',
            name: 'Morning report',
            action: {
              type: 'worktree_session_prompt',
              workspaceId: WORKSPACE_ID,
              worktreeId: WORKTREE_UUID,
              chatId: CHAT_ID,
              prompt: 'Write the report',
              inputMode: 'typed',
            },
            agentAuthor: {
              chat: {
                projectId: WORKSPACE_ID,
                worktreeId: WORKTREE_UUID,
                chatId: 'author',
              },
              recordedAt: '2026-11-01T00:00:00.000Z',
              ...(saved === undefined
                ? {}
                : { botModeOrigins: saved, starterRecorded: true as const }),
            },
          },
          SCOPE,
        );
        return source;
      },
      'a workflow': async (saved) => {
        const { pipelineTrustedCaller } =
          await import('../../agent-messaging/pipeline-caller');
        const caller = pipelineTrustedCaller({
          executionId: 'execution-1',
          pipelineId: 'pipeline-1',
          jobId: 'report',
          stepId: 'send',
          attempt: 1,
          iteration: 0,
          idempotencyKey: 'execution-1:send',
          ...(saved === undefined ? {} : { botModeOrigins: saved }),
        });
        return {
          executionId: caller.executionId,
          pipelineId: 'pipeline-1',
          stepId: caller.stepId,
          pipelineName: 'Report',
          owner: caller.owner,
          botModeOrigins: caller.botModeOrigins,
        };
      },
    };

    const cases = (['a schedule', 'a workflow'] as const).flatMap((sender) =>
      ([false, true] as const).flatMap((modesOn) =>
        SAVED.map(
          ([name, saved, record, starter, limits]) =>
            [
              `${sender} that saved ${name}`,
              modesOn ? 'on' : 'off',
              { sender, modesOn, saved, record, starter, limits },
            ] as const,
        ),
      ),
    );

    it.each(cases)(
      '%s, with Bot modes %s',
      async (_name, _modes, { sender, modesOn, saved, ...expected }) => {
        botModes.mockReturnValue(modesOn);
        const id = 'agent-message';
        const { buildPipelineSenderRequest } =
          await import('../../agent-messaging/sender-context');
        const built = buildPipelineSenderRequest(
          await senderOf[sender](saved),
          id,
          WORKSPACE_ID,
        );
        if (modesOn && saved === 'floor') {
          await expect(built).rejects.toMatchObject({
            code: 'authorization_conflict',
          });
          return;
        }
        const {
          agentSent,
          agentSenderProvenance: provenance,
          hiddenContext,
        } = await built;
        await withHostSendHarness(async ({ call, message }) => {
          await expect(
            call(
              'core.chat.message.send',
              {
                scope: { workspaceId: WORKSPACE_ID, worktreeId: WORKTREE_UUID },
                commandId: 'agent-command',
                chatId: CHAT_ID,
                messageId: id,
                text: 'Write the report',
                _meta: { idempotencyKey: 'agent-command' },
                agentSend: CoreChatMessageSendAgentSendSchema.parse({
                  version: 1,
                  agentSent,
                  provenance,
                  hiddenContext,
                }),
              },
              true,
            ),
          ).resolves.toMatchObject({ outcome: 'applied' });
          const row = await message(id);
          if (!row) throw new Error('Expected the message in its chat');
          expect(row.botModeOrigins).toEqual(expected.record);
          const { chatTurnStarter } =
            await import('../../../../../core-daemon/src/chat-turn-starter');
          expect(
            chatTurnStarter({ id: CHAT_ID, messages: [row] } as never, id),
          ).toBe(expected.starter);
          expect(messageOrigins(row as never)).toEqual(expected.limits);
        });
      },
    );
  });
}

export function registerDaemonHostSendPayerSuite(): void {
  registerRouteChangeCases();
  registerUnrecordedStarterCases();

  describe('a scheduled message starts its turn in the background service (CAN-9912)', () => {
    const REPORT = 'automation-run-1';
    const NOTICE = `${REPORT}-automation-info`;
    const AGENT_SENDER = {
      kind: 'project',
      projectType: 'code',
      projectId: 'sender-project',
      taskId: 'sender-task',
      chatId: 'sender-chat',
    };

    it('saves its start notice, run context and mark with the prompt, starts one turn under the stricter approval mode, and a repeat starts none', async () => {
      await withHostSendHarness(
        async ({ automation, binds, stored, message, attempt }) => {
          const beforeCommit = jest.fn();
          const scheduled = request(REPORT, { approvalMode: 'auto' });
          await automation(scheduled, {
            beforeCommit,
            savedApprovalMode: 'ask',
          });
          await boundTurn(binds, REPORT);
          await expect(message(NOTICE)).resolves.toMatchObject({
            role: 'system',
            blocks: [
              { type: 'automation_info', activityName: 'Morning report' },
            ],
          });
          const { all } = await stored();
          expect(all.indexOf(NOTICE)).toBeLessThan(
            all.indexOf(`Prompt ${REPORT}`),
          );
          expect(all).toContain('"executionContext":"personal"');
          await expect(attempt(REPORT)).resolves.toMatchObject({
            automationRun: true,
            automatic: true,
            intent: { approval: { mode: 'ask' } },
          });
          await automation(scheduled, { savedApprovalMode: 'ask' });
          expect(binds).toHaveLength(1);
          expect((await stored()).all.split(`Prompt ${REPORT}`)).toHaveLength(
            all.split(`Prompt ${REPORT}`).length,
          );
          expect(beforeCommit).toHaveBeenCalledTimes(1);
        },
      );
    });

    it('a connection lost after the message was saved starts that one turn and checks the hold once', async () => {
      await withHostSendHarness(async ({ automation, binds, message }) => {
        const beforeCommit = jest.fn();
        let lost = 0;
        await automation(request(REPORT), {
          beforeCommit,
          afterSend: () => {
            lost += 1;
            if (lost === 1) throw new CanopyOutcomeUnknownError();
          },
        });
        await boundTurn(binds, REPORT);
        expect(lost).toBeGreaterThan(1);
        expect(binds).toHaveLength(1);
        expect(beforeCommit).toHaveBeenCalledTimes(1);
        await expect(message(REPORT)).resolves.toMatchObject({ role: 'user' });
      });
    });

    it("one that only the app's sign-in token pays for asks for a lease of that token alone, and starts nothing without it", async () => {
      const requests: AttestRequest[] = [];
      const payer: HarnessPayer = {
        preferences: { aiCreditsRoutingMode: 'off' },
        now: () => NOW,
        asked: [],
        vouch: (asked) => {
          requests.push(asked);
          return { status: 'failure', message: 'x', reason: 'app_token' };
        },
      };
      await withHostSendHarness(
        async ({ automation, binds, stored, attempt }) => {
          await expect(
            refusal(
              automation(
                request(REPORT, {
                  providerType: 'claude',
                  deferredToolsAllowed: false,
                }),
              ),
            ),
          ).resolves.toMatchObject({ details: { reason: 'native_auth' } });
          expect(
            requests.map(({ binding }) => [binding.provider, binding.route]),
          ).toEqual([
            ['claude', 'native'],
            ['claude', 'apiKey'],
          ]);
          expect(binds).toEqual([]);
          expect((await stored()).queued).toEqual([]);
          await expect(attempt(REPORT)).resolves.not.toHaveProperty(
            'queuedBehindHost',
          );
        },
        { payer, providerType: 'claude' },
      );
    });

    it('a schedule on hold, here or in the background service, saves and starts nothing', async () => {
      await withHostSendHarness(
        async ({ automation, binds, revision, dataRoot }) => {
          const before = await revision();
          await expect(
            automation(request(REPORT), {
              beforeCommit: () => {
                throw new Error('This schedule is on hold.');
              },
            }),
          ).rejects.toThrow('This schedule is on hold.');
          await writeFile(
            join(dataRoot, 'automation-rollback-holds.json'),
            JSON.stringify({
              version: 1,
              entries: [{ scheduleId: 'schedule-1', pipelineIds: [] }],
            }),
          );
          await expect(
            refusal(automation(request(REPORT))),
          ).resolves.toMatchObject({ details: { reason: 'schedule_held' } });
          expect(await revision()).toBe(before);
          expect(binds).toEqual([]);
        },
      );
    });

    it('behind a running turn it waits as a row that still names its schedule and run', async () => {
      await withHostSendHarness(
        async ({ automation, route, stored, attempt, binds }) => {
          await route(request('m-first', { resumesInterruptedTurn: true }), {
            trusted: { feature: 'usage-resume', initiator: 'local' },
          });
          await boundTurn(binds, 'm-first');
          await automation(request(REPORT));
          const { all, queued } = await stored();
          expect(queued).toEqual([REPORT]);
          expect(all).toContain('"nativeAutomationScheduleId":"schedule-1"');
          expect(all).toContain(`"nativeAutomationRunInputId":"${REPORT}"`);
          await expect(attempt(REPORT)).resolves.toMatchObject({
            automationRun: true,
          });
          expect(binds).toHaveLength(1);
        },
      );
    });

    const settle = (
      call: Harness['leased'],
      commandId = chatSendCommandId(CHAT_ID, REPORT, (input) =>
        createHash('sha256').update(input).digest('hex'),
      ),
      ask: { readonly reportOutcome?: true } = {},
    ): Promise<unknown> =>
      call('core.chat.send.supersede', {
        scope: { workspaceId: WORKSPACE_ID, worktreeId: WORKTREE_UUID },
        chatId: CHAT_ID,
        commandId,
        endUnstarted: { messageId: REPORT, ...ask },
      });
    const appIsGone = {
      beforeLaunch: (): Promise<never> =>
        Promise.reject(new Error('The app is gone.')),
    };

    const REPLY = 'The report is ready.';
    const REPLIED = [
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        type: 'item.completed',
        item: { id: 'reply-1', type: 'agent_message', text: REPLY },
      },
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        type: 'turn.completed',
        usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 },
      },
    ];
    const promptsIn = (all: string): number =>
      all.split(`Prompt ${REPORT}`).length;

    it('runs once and has its reply saved when the app restarts while its turn runs', async () => {
      await withHostSendHarness(
        async ({ automation, leased, binds, stored, emit, finish }) => {
          await automation(request(REPORT));
          await boundTurn(binds, REPORT);
          const prompts = promptsIn((await stored()).all);
          await expect(settle(leased)).resolves.toMatchObject({
            unstarted: 'unchanged',
          });
          await emit(REPORT, REPLIED);
          finish(REPORT);
          await expect(settle(leased)).resolves.toMatchObject({
            unstarted: 'unchanged',
          });
          const { all } = await stored();
          expect(all).toContain(REPLY);
          expect(all).not.toContain('"interruptedTurns"');
          expect(promptsIn(all)).toBe(prompts);
          expect(binds).toHaveLength(1);
        },
      );
    });

    it.each([
      ['while its turn runs', false],
      ['after its reply, which stays saved', true],
    ] as const)(
      'runs once when core-daemon restarts %s, also when the same run is sent again',
      async (_when, replied) => {
        await withHostSendHarness(
          async ({
            automation,
            binds,
            stored,
            emit,
            finish,
            settled,
            restart,
          }) => {
            await automation(request(REPORT));
            await boundTurn(binds, REPORT);
            if (replied) {
              await emit(REPORT, REPLIED);
              finish(REPORT);
              await settled();
            }
            const prompts = promptsIn((await stored()).all);
            await restart();
            await Promise.allSettled([automation(request(REPORT))]);
            const { all } = await stored();
            expect(binds).toHaveLength(1);
            expect(promptsIn(all)).toBe(prompts);
            expect(all.includes(REPLY)).toBe(replied);
          },
        );
      },
      60_000,
    );

    it('is saved and started with only the permissions the app itself asks core-daemon for', async () => {
      await withHostSendHarness(
        async ({ automation, binds, message }) => {
          await automation(request(REPORT));
          await boundTurn(binds, REPORT);
          await expect(message(NOTICE)).resolves.toMatchObject({
            blocks: [{ type: 'automation_info' }],
          });
          expect(binds).toHaveLength(1);
        },
        { appConnections: true },
      );
    });

    it.each([
      ['an organization run', 'org:acme', 'personal'],
      ['a personal run', 'personal', 'org:acme'],
      [
        'an organization run into a chat without an owner',
        'org:acme',
        undefined,
      ],
    ])(
      '%s never waits in a busy chat that has another owner',
      async (_name, executionContext, owner) => {
        await withHostSendHarness(
          async ({ automation, route, patchTab, binds, stored }) => {
            await route(request('m-first', { resumesInterruptedTurn: true }), {
              trusted: { feature: 'usage-resume', initiator: 'local' },
            });
            await boundTurn(binds, 'm-first');
            if (owner) await patchTab({ executionContext: owner });
            await expect(
              automation(request(REPORT), { executionContext }),
            ).rejects.toMatchObject({
              payload: { details: { reason: 'automation_owner_differs' } },
            });
            const { all, queued } = await stored();
            expect(queued).toEqual([]);
            expect(all).not.toContain(`Prompt ${REPORT}`);
            expect(binds).toHaveLength(1);
          },
        );
      },
    );

    it('a run whose message the person stops before its turn starts is not reported as started', async () => {
      await withHostSendHarness(async ({ automation, binds }) => {
        await expect(
          automation(request(REPORT), {
            afterSend: () =>
              endDaemonSendWaits({
                projectId: WORKSPACE_ID,
                worktreeId: WORKTREE_UUID,
                chatId: CHAT_ID,
              }),
            beforeLaunch: () =>
              Promise.reject(
                new CanopyOperationError({
                  kind: 'failed_precondition',
                  code: 'core.chat.turn.launch.refused',
                  message: 'The turn did not start.',
                  details: { reason: 'stopped_before_handoff' },
                  retry: { kind: 'never' },
                }),
              ),
          }),
        ).rejects.toThrow('stopped before its turn started');
        expect(binds).toEqual([]);
      });
    });

    it('a message the app saved and never launched ends as interrupted when the app asks, once, and can no longer start', async () => {
      await withHostSendHarness(
        async ({ automation, leased, binds, stored, attempt, revision }) => {
          await expect(
            automation(request(REPORT), appIsGone),
          ).rejects.toBeInstanceOf(Error);
          await expect(settle(leased)).resolves.toMatchObject({
            outcome: 'applied',
            messageId: REPORT,
            unstarted: 'ended',
          });
          expect((await stored()).all).toContain(
            `"interruptedTurns":{"${REPORT}":`,
          );
          await expect(attempt(REPORT)).resolves.toMatchObject({
            state: 'stopped',
            reason: 'stopped_before_handoff',
          });
          const settled = await revision();
          await expect(settle(leased)).resolves.toMatchObject({
            unstarted: 'unchanged',
          });
          expect(await revision()).toBe(settled);
          await expect(automation(request(REPORT))).rejects.toBeInstanceOf(
            Error,
          );
          expect(binds).toEqual([]);
        },
      );
    });

    it('a launch already on its way when the message is ended is refused, so its turn never starts', async () => {
      await withHostSendHarness(
        async ({ automation, leased, binds, stored, attempt }) => {
          const answers: unknown[] = [];
          await expect(
            automation(request(REPORT), {
              beforeLaunch: async () => {
                answers.push(await settle(leased));
              },
            }),
          ).rejects.toBeInstanceOf(Error);
          expect(answers[0]).toMatchObject({ unstarted: 'ended' });
          expect(binds).toEqual([]);
          await expect(attempt(REPORT)).resolves.toMatchObject({
            state: 'stopped',
          });
          expect((await stored()).all).toContain(
            `"interruptedTurns":{"${REPORT}":`,
          );
        },
      );
    });

    const saveAs = (call: Harness['call']): Promise<unknown> =>
      call(
        'core.chat.message.send',
        {
          scope: { workspaceId: WORKSPACE_ID, worktreeId: WORKTREE_UUID },
          commandId: 'own-command',
          chatId: CHAT_ID,
          messageId: REPORT,
          text: 'Write the report',
          _meta: { idempotencyKey: 'own-command' },
        },
        true,
      );

    it.each([
      ['that command', 'own-command'],
      ['the standard command of its message', undefined],
    ])(
      'ends a message saved under its own command when asked by %s, and changes nothing for any other',
      async (_name, commandId) => {
        await withHostSendHarness(
          async ({ call, leased, binds, stored, revision, attempt }) => {
            await saveAs(call);
            const before = await revision();
            await expect(
              settle(leased, 'another-command'),
            ).rejects.toMatchObject({
              payload: {
                kind: 'failed_precondition',
                details: { reason: 'other_command' },
              },
            });
            expect(await revision()).toBe(before);
            await expect(attempt(REPORT)).resolves.toMatchObject({
              state: 'admitted',
            });
            await expect(settle(leased, commandId)).resolves.toMatchObject({
              outcome: 'applied',
              messageId: REPORT,
              unstarted: 'ended',
            });
            expect((await stored()).all).toContain(
              `"interruptedTurns":{"${REPORT}":`,
            );
            expect(binds).toEqual([]);
          },
        );
      },
    );

    it('refuses a late save of a message it never had, under the command that was named', async () => {
      await withHostSendHarness(async ({ call, leased, message }) => {
        await expect(settle(leased, 'own-command')).resolves.toMatchObject({
          outcome: 'superseded',
        });
        await expect(saveAs(call)).rejects.toMatchObject({
          payload: { kind: 'conflict' },
        });
        await expect(message(REPORT)).resolves.toBeNull();
      });
    });

    it('asking about a turn that already runs, or one that ended, changes nothing', async () => {
      await withHostSendHarness(
        async ({ automation, leased, binds, stored, revision, finish }) => {
          await automation(request(REPORT));
          await boundTurn(binds, REPORT);
          const before = await revision();
          await expect(settle(leased)).resolves.toMatchObject({
            unstarted: 'unchanged',
          });
          expect(await revision()).toBe(before);
          expect((await stored()).all).not.toContain('"interruptedTurns"');
          finish(REPORT);
          await expect(settle(leased)).resolves.toMatchObject({
            unstarted: 'unchanged',
          });
          expect((await stored()).all).not.toContain('"interruptedTurns"');
        },
      );
    });

    it('says that a turn started, while it runs and after it ended, but only to an app that asks', async () => {
      await withHostSendHarness(
        async ({ automation, leased, binds, finish, schemaRevisions }) => {
          expect(schemaRevisions.get('core.chat.send.supersede')).toBe(3);
          await automation(request(REPORT));
          await boundTurn(binds, REPORT);
          const started = {
            outcome: 'applied',
            unstarted: 'unchanged',
            unchangedOutcome: 'started',
          };
          const ask = { reportOutcome: true } as const;
          await expect(settle(leased, undefined, ask)).resolves.toMatchObject(
            started,
          );
          await expect(settle(leased)).resolves.not.toHaveProperty(
            'unchangedOutcome',
          );
          finish(REPORT);
          await expect(settle(leased, undefined, ask)).resolves.toMatchObject(
            started,
          );
        },
      );
    });

    it('says that a message it ended earlier never started, and adds nothing to the answer that ends it', async () => {
      await withHostSendHarness(async ({ automation, leased }) => {
        await expect(
          automation(request(REPORT), appIsGone),
        ).rejects.toBeInstanceOf(Error);
        const ask = { reportOutcome: true } as const;
        const first = await settle(leased, undefined, ask);
        expect(first).toMatchObject({ unstarted: 'ended' });
        expect(first).not.toHaveProperty('unchangedOutcome');
        await expect(settle(leased, undefined, ask)).resolves.toMatchObject({
          unstarted: 'unchanged',
          unchangedOutcome: 'not_started',
        });
      });
    });

    it('a message that still waits behind a running turn is reported as unknown', async () => {
      await withHostSendHarness(
        async ({ automation, route, leased, binds }) => {
          await route(request('m-first', { resumesInterruptedTurn: true }), {
            trusted: { feature: 'usage-resume', initiator: 'local' },
          });
          await boundTurn(binds, 'm-first');
          await automation(request(REPORT));
          await expect(
            settle(leased, undefined, { reportOutcome: true }),
          ).resolves.toMatchObject({
            unstarted: 'unchanged',
            unchangedOutcome: 'unknown',
          });
        },
      );
    });

    const workerClaim = {
      launchRequestId: 'launch-1',
      intentDigest: 'digest',
      turnRunId: 'run-1',
    };
    const appClaim = { ...workerClaim, host: 'electron_main' };
    const stopped = { state: 'stopped', reason: 'stopped_before_handoff' };
    const refused = { state: 'rejected', reason: 'harness_unavailable' };
    const accepted = { state: 'accepted', acceptedRevision: 1 };
    const failedLater = {
      state: 'ended',
      outcome: 'failed',
      acceptedRevision: 1,
    };

    it.each<
      [
        string,
        'started' | 'not_started' | 'unknown',
        readonly Record<string, unknown>[],
        Record<string, unknown>?,
      ]
    >([
      [
        'a turn that runs',
        'started',
        [{ ...accepted, claim: workerClaim }],
        {},
      ],
      [
        'a turn that started and later failed',
        'started',
        [{ ...failedLater, claim: workerClaim }],
        {},
      ],
      [
        'a turn that started and was then stopped',
        'started',
        [{ ...failedLater, outcome: 'cancelled', claim: workerClaim }],
        {},
      ],
      [
        'a turn the app runs, once its agent took the prompt',
        'started',
        [{ ...accepted, claim: appClaim, promptAcceptedKey: 'key' }],
        {},
      ],
      [
        'a turn that started, then a retry that was stopped first',
        'started',
        [{ ...failedLater, claim: workerClaim }, stopped],
        {},
      ],
      [
        'a started turn in a chat that is now read-only',
        'started',
        [{ ...accepted, claim: workerClaim }],
        { readOnly: true },
      ],
      [
        'a launch that was refused before a claim',
        'not_started',
        [{ state: 'rejected', reason: 'model_policy_blocked' }],
        {},
      ],
      [
        'a launch the agent runner refused',
        'not_started',
        [{ ...refused, claim: workerClaim }],
        {},
      ],
      [
        'a launch that was stopped before a claim',
        'not_started',
        [stopped],
        {},
      ],
      [
        'a launch the app claimed and was stopped before opening',
        'not_started',
        [{ ...stopped, claim: appClaim }],
        {},
      ],
      [
        'a turn the app opened without handing over the prompt',
        'not_started',
        [{ ...failedLater, claim: appClaim, promptNotHandedOver: true }],
        {},
      ],
      [
        'a refused launch in a chat that is now read-only',
        'not_started',
        [{ ...refused, claim: workerClaim }],
        { readOnly: true },
      ],
      [
        'a launch that is still being claimed',
        'unknown',
        [{ state: 'claimed', claim: workerClaim }],
        {},
      ],
      [
        'a launch the app is still claiming',
        'unknown',
        [{ state: 'claimed', claim: appClaim }],
        {},
      ],
      [
        'a retry still being claimed after a refused launch',
        'unknown',
        [
          { ...refused, claim: workerClaim },
          { state: 'claimed', claim: { ...workerClaim, turnRunId: 'run-2' } },
        ],
        {},
      ],
      [
        'a turn the app opened, before its agent took the prompt',
        'unknown',
        [{ ...accepted, claim: appClaim }],
        {},
      ],
      [
        'a run that ended without a sign that it started',
        'unknown',
        [{ state: 'ended', outcome: 'interrupted', claim: workerClaim }],
        {},
      ],
      [
        'a claimed launch that was stopped after it may have been handed over',
        'unknown',
        [{ ...stopped, claim: workerClaim }],
        {},
      ],
      [
        'a launch whose delivery was never confirmed',
        'unknown',
        [
          {
            state: 'rejected',
            reason: 'delivery_unconfirmed',
            claim: workerClaim,
          },
        ],
        {},
      ],
      [
        'a stopped launch after a run that may have started',
        'unknown',
        [
          { state: 'ended', outcome: 'interrupted', claim: workerClaim },
          stopped,
        ],
        {},
      ],
      [
        'a message that was steered into a running turn',
        'unknown',
        [{ ...stopped, stopRequestId: 'steer-claim:attempt-1' }],
        {},
      ],
      [
        'a message that ran as part of another one',
        'unknown',
        [
          stopped,
          {
            ...accepted,
            messageId: 'message-2',
            claim: appClaim,
            combinedMessageIds: [REPORT, 'message-2'],
          },
        ],
        {},
      ],
      [
        'a stopped launch of a message the chat shows as accepted',
        'unknown',
        [stopped],
        { lastAcceptedUserMessageId: REPORT },
      ],
      ['a message without a launch record', 'unknown', [], {}],
      ['a chat that is gone', 'unknown', [], undefined],
    ])(
      '%s is reported as %s, and the chat stays as it was',
      async (_name, unchangedOutcome, launches, tab = undefined) => {
        await loadUnstarted(
          async ({ endUnstartedTurn, ChatTurnLaunchAttemptsView }) => {
            const ledger = {
              version: 1,
              floor: 0,
              records: launches.map((launch, index) => ({
                attemptRef: `attempt-${index}`,
                admissionGeneration: index + 1,
                chatId: CHAT_ID,
                messageId: REPORT,
                eventNamespace: 'initial',
                revision: 1,
                ...launch,
              })),
            };
            const view = new ChatTurnLaunchAttemptsView(ledger, 2);
            expect(view.toLedger().records).toHaveLength(launches.length);
            const changes: unknown[] = [];
            const state = {
              tabsFile: {
                tabs: tab
                  ? [
                      {
                        id: CHAT_ID,
                        messages: [{ id: REPORT, role: 'user', blocks: [] }],
                        ...tab,
                      },
                    ]
                  : [],
              },
              runtimeByChatId: {},
            };
            await expect(
              endUnstartedTurn(
                {
                  transactWith: async (
                    _scope: unknown,
                    write: (...args: unknown[]) => Promise<unknown[]>,
                  ) => {
                    changes.push(
                      ...(await write(state, 2, { turnLaunchAttempts: view })),
                    );
                  },
                } as never,
                SCOPE,
                { chatId: CHAT_ID, messageId: REPORT },
                NOW,
                {},
              ),
            ).resolves.toEqual({ end: 'unchanged', unchangedOutcome });
            expect(changes).toEqual([]);
            expect(view.toLedger()).toEqual(ledger);
          },
        );
      },
    );

    it.each([
      ['in a free chat', false],
      ['after waiting in a busy chat', true],
    ] as const)(
      'core-daemon reads a run without a recorded starter list as unknown %s',
      async (_name, busy) => {
        await withHostSendHarness(
          async ({
            automation,
            route,
            binds,
            finish,
            launchQueued,
            starter,
          }) => {
            if (busy) {
              await route(
                request('m-first', { resumesInterruptedTurn: true }),
                {
                  trusted: { feature: 'usage-resume', initiator: 'local' },
                },
              );
              await boundTurn(binds, 'm-first');
            }
            await automation(request(REPORT));
            if (busy) {
              finish('m-first');
              await launchQueued(REPORT);
            }
            await boundTurn(binds, REPORT);
            await expect(starter(REPORT)).resolves.toBe('unknown');
          },
        );
      },
    );

    it.each([
      ['a scheduled run without a starter list', true, undefined, 'unknown'],
      ['a scheduled run whose list is empty', true, [], 'ordinary'],
      ['a scheduled run a Bot started', true, ['app_advisor'], 'bot'],
      ['a message a person sent', false, undefined, 'ordinary'],
    ] as const)(
      'after a usage limit, the resume of %s that the app ran keeps its starter in core-daemon',
      async (_name, scheduled, botModeOrigins, expected) => {
        const id = scheduled ? REPORT : 'm-person';
        const first = request(id, {
          initiationSource: scheduled ? 'automation' : 'user',
          ...(scheduled && { automationName: 'Morning report' }),
          ...(botModeOrigins && { botModeOrigins: [...botModeOrigins] }),
        });
        const notice = buildAutomationInfoMessage(first, id, [], NOW - 2);
        const messages = [
          ...(notice ? [notice] : []),
          buildUserMessage(first, NOW - 1),
        ];
        expect(messages.at(-1)?.userMessageSource).toBe('human');
        await withHostSendHarness(async ({ save, route, binds, starter }) => {
          await save(messages);
          await expect(starter(id)).resolves.toBe(expected);
          const resume = buildTrustedAutoResume(
            { messages, providerType: 'codex' },
            'usage_limit',
            NOW,
            id,
          );
          await route(
            request('m-resume', {
              text: resume.text,
              autoResume: resume.autoResume,
              resumesInterruptedTurn: true,
            }),
            { trusted: { feature: 'usage-resume', initiator: 'local' } },
          );
          await boundTurn(binds, 'm-resume');
          await expect(starter('m-resume')).resolves.toBe(expected);
        });
      },
    );

    it("reads a resume of the app's own retry of a person's message as unknown, because the retry has a start notice and no record", async () => {
      const command = jest.fn<Promise<never>, [unknown]>(() =>
        Promise.resolve({ outcome: 'applied' } as never),
      );
      await sendRetryThroughCommandPort(
        { command, getCommandReceipt: () => Promise.resolve(null) },
        {
          projectId: WORKSPACE_ID,
          worktreeId: WORKTREE_UUID,
          chatId: CHAT_ID,
          provider: 'codex',
        } as never,
        { text: 'Try again', resendsUserMessage: true },
        'm-retry',
      );
      expect(command.mock.calls[0]?.[0]).toMatchObject({
        command: {
          userMessageId: 'm-retry',
          systemInitiation: { initiationSource: 'automation' },
        },
      });
      const person = request('m-person', { initiationSource: 'user' });
      const retry = request('m-retry', { initiationSource: 'automation' });
      const notice = buildAutomationInfoMessage(retry, 'm-retry', [], NOW - 2);
      if (!notice) throw new Error('Expected a start notice');
      const messages = [
        buildUserMessage(person, NOW - 3),
        notice,
        buildUserMessage(retry, NOW - 1),
      ];
      await withHostSendHarness(async ({ save, route, binds, starter }) => {
        await save(messages);
        await expect(starter('m-person')).resolves.toBe('ordinary');
        const resume = buildTrustedAutoResume(
          { messages, providerType: 'codex' },
          'usage_limit',
          NOW,
          'm-retry',
        );
        await route(
          request('m-resume', {
            text: resume.text,
            autoResume: resume.autoResume,
            resumesInterruptedTurn: true,
          }),
          { trusted: { feature: 'usage-resume', initiator: 'local' } },
        );
        await boundTurn(binds, 'm-resume');
        await expect(starter('m-resume')).resolves.toBe('unknown');
      });
    });

    it.each([
      ['starts at once', false],
      ['waited in the queue', true],
    ] as const)(
      'a run whose agent author saved an empty list goes to core-daemon, which reads an ordinary starter when it %s',
      async (_name, waits) => {
        const { inApp, inCoreDaemon } = await runScheduleThroughService({
          author: { botModeOrigins: [], starterRecorded: true },
        });
        expect(inApp).toEqual([]);
        const [saved] = inCoreDaemon;
        if (!saved) throw new Error('Expected a send to core-daemon');
        const sent = {
          ...saved,
          projectId: WORKSPACE_ID,
          worktreeId: WORKTREE_UUID,
          chatId: CHAT_ID,
        };
        expect(sent.botModeOrigins).toEqual([]);
        await withHostSendHarness(
          async ({
            automation,
            route,
            binds,
            finish,
            launchQueued,
            starter,
          }) => {
            if (waits) {
              await route(
                request('m-first', { resumesInterruptedTurn: true }),
                {
                  trusted: { feature: 'usage-resume', initiator: 'local' },
                },
              );
              await boundTurn(binds, 'm-first');
            }
            await automation(sent);
            if (waits) {
              finish('m-first');
              await launchQueued(sent.userMessageId);
            }
            await boundTurn(binds, sent.userMessageId);
            await expect(starter(sent.userMessageId)).resolves.toBe('ordinary');
          },
        );
      },
    );

    it.each([
      ['no Bot started it', { botModeOrigins: [] }, 1, 'ordinary'],
      ['a Bot started it', { botModeOrigins: ['app_advisor'] }, 1, 'bot'],
      [
        "it carries only an agent's proof, which names no list",
        {
          agentSend: {
            version: 1,
            agentSent: {
              sender: AGENT_SENDER,
              chatTitle: 'Planner',
              projectLabel: 'Sender project',
            },
            provenance: {
              version: 1,
              capturedAt: '2026-12-22T00:00:00.000Z',
              acceptedInputId: REPORT,
              sender: AGENT_SENDER,
              owner: { kind: 'personal' },
            },
            hiddenContext: {
              kind: 'agent-sender-context',
              text: 'This message was sent by the Planner chat.',
            },
          },
        },
        CORE_CHAT_TURN_LAUNCH_AGENT_SENDER_REVISION,
        'unknown',
      ],
    ])(
      'a scheduled message the app runs is saved with what the app sent, and its starter read from it, when %s',
      async (_name, sender, revision, expected) => {
        await withHostSendHarness(
          async ({ leased, message, starter }) => {
            const scope = {
              workspaceId: WORKSPACE_ID,
              worktreeId: WORKTREE_UUID,
            };
            const text = `Prompt ${REPORT}`;
            const intent = {
              cwdRootId: 'root-a',
              model: {
                selectedModelId: 'gpt-6-luna',
                thinkingLevel: null,
                speed: null,
                contextWindow: null,
              },
              approval: { mode: 'ask', policyRevision: 0 },
            };
            const { launchReceipt: receipt } = (await leased(
              'core.chat.message.send',
              {
                scope,
                chatId: CHAT_ID,
                messageId: REPORT,
                commandId: 'app-run',
                text,
                launchIntent: intent,
                stagePrompt: true,
                ...sender,
                _meta: { idempotencyKey: 'app-run' },
              },
            )) as { readonly launchReceipt?: unknown };
            expect(receipt).toBeDefined();
            await leased('core.chat.turn.launch', {
              scope,
              chatId: CHAT_ID,
              messageId: REPORT,
              receipt,
              intent,
              host: 'electron_main',
              opening: {
                stagedPrompt: { text },
                automationStartBanner: { activityName: 'Morning report' },
              },
              launchRequestId: 'app-launch',
              revision,
              _meta: { idempotencyKey: 'app-launch' },
            });
            const saved = await message(REPORT);
            expect(saved).toMatchObject({ role: 'user' });
            expect(saved?.botModeOrigins).toEqual(
              'botModeOrigins' in sender ? sender.botModeOrigins : undefined,
            );
            expect(saved?.agentSent !== undefined).toBe('agentSend' in sender);
            await expect(starter(REPORT)).resolves.toBe(expected);
          },
          { mainHosted: true },
        );
      },
    );

    it.each([
      ['a scheduled message counts as an unattended run', true],
      ["a resumed message doesn't count as an unattended run", false],
    ])('while its turn runs, %s', async (_name, scheduled) => {
      await withHostSendHarness(async ({ automation, route, binds, call }) => {
        if (scheduled) await automation(request(REPORT));
        else
          await route(request(REPORT, { resumesInterruptedTurn: true }), {
            trusted: { feature: 'usage-resume', initiator: 'local' },
          });
        await boundTurn(binds, REPORT);
        await expect(
          call(
            'core.chat.queue.snapshot.get',
            {
              scope: { workspaceId: WORKSPACE_ID, worktreeId: WORKTREE_UUID },
              runningTurnsOnly: true,
            },
            true,
          ),
        ).resolves.toEqual({
          snapshots: [],
          runningTurns: [
            {
              chatId: CHAT_ID,
              userMessageId: REPORT,
              ...(scheduled && { automation: true }),
            },
          ],
        });
      });
    });
  });

  describe("a window's press runs only on what its composer showed would pay (CAN-6997)", () => {
    const CREDITS = {
      active: true,
      scope: 'persistent' as const,
      activatedAt: 5,
    };
    const CREDITS_CHOICE = {
      kind: 'ai_credits' as const,
      scope: 'persistent' as const,
      activatedAt: 5,
    };
    const SUBSCRIPTION_SHOWN = {
      from: 'composer' as const,
      displayed: 'subscription' as const,
      choice: { kind: 'default' as const },
    };
    const CREDITS_SHOWN = {
      from: 'composer' as const,
      displayed: 'ai_credits' as const,
      choice: CREDITS_CHOICE,
    };
    const billed = (
      aiCreditsRoutingMode: 'off' | 'on' | 'on-quota' = 'off',
    ): HarnessPayer & { clock: { now: number } } => {
      const clock = { now: NOW };
      return {
        preferences: { aiCreditsRoutingMode },
        now: () => clock.now,
        asked: [],
        clock,
      };
    };
    const window = { caller: WINDOW_CALLER };

    it('delivers the viewed worktree plan to the worker without changing the saved prompt', async () => {
      const activePlan = { planId: 'plan-1', viewedRevisionNumber: 3 };
      const activePlanInstruction = jest.fn(() =>
        Promise.resolve({
          id: 'active-plan:plan-1',
          text: 'Read the selected worktree plan',
        }),
      );
      await withHostSendHarness(
        async ({ route, binds, message }) => {
          await expect(
            route(press('m-plan', SUBSCRIPTION_SHOWN, { activePlan }), window),
          ).resolves.toEqual({ disposition: 'dispatched' });
          const turn = await boundTurn(binds, 'm-plan');
          expect(activePlanInstruction).toHaveBeenCalledWith(
            expect.objectContaining({
              ...SCOPE,
              ...activePlan,
              purpose: 'active-plan',
            }),
          );
          const opening = turn.launch?.prompt.blocks[0];
          expect(opening?.type === 'text' && opening.text).toContain(
            'Read the selected worktree plan',
          );
          expect(await message('m-plan')).toMatchObject({
            blocks: [{ type: 'text', text: 'Prompt m-plan' }],
          });
          expect(binds).toHaveLength(1);
        },
        { payer: billed(), activePlanInstruction },
      );
    });

    it('a chat moved to AI Credits after Send is refused before main or a provider is asked, and only a new press spends them', async () => {
      const pay = billed();
      await withHostSendHarness(
        async ({ route, patchTab, binds, message }) => {
          await expect(
            refusal(
              route(press('m-moved', SUBSCRIPTION_SHOWN), {
                ...window,
                beforeLaunch: () => patchTab({ aiCreditsRouting: CREDITS }),
              }),
            ),
          ).resolves.toMatchObject({
            kind: 'failed_precondition',
            details: { reason: 'billing_choice_changed' },
          });
          expect([pay.asked, binds]).toEqual([[], []]);
          await expect(message('m-moved')).resolves.toMatchObject({
            blocks: [{ type: 'text', text: 'Prompt m-moved' }],
          });
          await route(press('m-moved', SUBSCRIPTION_SHOWN), window).catch(
            () => undefined,
          );
          expect([pay.asked, binds]).toEqual([[], []]);
          await expect(
            route(
              press('m-again', CREDITS_SHOWN, { aiCreditsRouting: CREDITS }),
              window,
            ),
          ).resolves.toEqual({ disposition: 'dispatched' });
          await boundTurn(binds, 'm-again');
          expect(pay.asked).toEqual(['aiCredits']);
        },
        { payer: pay },
      );
    });

    describe('a message from the window that core-daemon refused to start', () => {
      const UNKNOWN_OWNER =
        "Couldn't verify who owned this work when the message was sent. Send the message again.";
      const pressed = {
        ...window,
        localComposer: {
          assertNoEarlierAttempt: (): void => undefined,
          mayHaveWritten: (): boolean => false,
          assertFresh: (): void => undefined,
          disconnected: (cause: unknown): never => {
            throw new Error('disconnected', { cause });
          },
          writing: () => (): void => undefined,
          finish: (): void => undefined,
        } satisfies LocalComposerPress,
      };
      const thrownBy = (send: Promise<unknown>): Promise<unknown> =>
        send.then(
          () => undefined,
          (error: unknown) => error,
        );
      const EARLIER: readonly PersistedChatMessage[] = [
        {
          id: 'u-earlier',
          role: 'user',
          timestamp: NOW - 2,
          blocks: [{ type: 'text', text: 'Earlier' }],
        },
        {
          id: 'a-earlier',
          role: 'assistant',
          timestamp: NOW - 1,
          blocks: [{ type: 'text', text: 'Done.' }],
        },
      ];
      const withCredits = (id: string): ChatSendMessageRequest =>
        press(id, CREDITS_SHOWN, { aiCreditsRouting: CREDITS });

      it.each([
        ['first', []],
        ['later', EARLIER],
      ] as const)(
        'ends as failed when nobody could say who owned the work, and the next one runs: a %s message',
        async (_which, earlier) => {
          let owner: 'personal' | 'unknown' = 'unknown';
          await withHostSendHarness(
            async ({ route, patchTab, save, binds, message, attempt }) => {
              await patchTab({ aiCreditsRouting: CREDITS });
              await save(earlier);
              const error = await thrownBy(
                route(withCredits('m-refused'), pressed),
              );
              expect(savedSendRefusal(error)).toEqual({
                code: 'background_service_unavailable',
                message: UNKNOWN_OWNER,
                saved: true,
              });
              await expect(attempt('m-refused')).resolves.toMatchObject({
                state: expect.stringMatching(/^(stopped|rejected)$/) as unknown,
              });
              await expect(message('m-refused')).resolves.toMatchObject({
                blocks: [{ type: 'text', text: 'Prompt m-refused' }],
              });
              expect(binds).toEqual([]);
              owner = 'personal';
              await expect(
                route(withCredits('m-next'), pressed),
              ).resolves.toEqual({ disposition: 'dispatched' });
              await boundTurn(binds, 'm-next');
              expect(binds).toHaveLength(1);
            },
            { payer: billed(), workOwner: () => owner },
          );
        },
      );

      it.each([
        ['first', []],
        ['later', EARLIER],
      ] as const)(
        'ends as failed when its payer changed after Send, and the next one runs: a %s message',
        async (_which, earlier) => {
          await withHostSendHarness(
            async ({ route, patchTab, save, binds, attempt }) => {
              await save(earlier);
              const error = await thrownBy(
                route(press('m-refused', SUBSCRIPTION_SHOWN), {
                  ...pressed,
                  beforeLaunch: () => patchTab({ aiCreditsRouting: CREDITS }),
                }),
              );
              expect(error).toMatchObject({
                payload: { details: { reason: 'billing_choice_changed' } },
              });
              expect(savedSendRefusal(error)).toMatchObject({ saved: true });
              await expect(attempt('m-refused')).resolves.toMatchObject({
                state: expect.stringMatching(/^(stopped|rejected)$/) as unknown,
              });
              await expect(
                route(withCredits('m-next'), pressed),
              ).resolves.toEqual({ disposition: 'dispatched' });
              await boundTurn(binds, 'm-next');
            },
            { payer: billed() },
          );
        },
      );

      it('is not ended when no answer came back, because its turn may be running', async () => {
        await withHostSendHarness(
          async ({ route, attempt }) => {
            const error = await thrownBy(
              route(press('m-lost', SUBSCRIPTION_SHOWN), {
                ...pressed,
                beforeLaunch: () => Promise.reject(new Error('No answer.')),
              }),
            );
            expect(error).toBeInstanceOf(Error);
            expect(savedSendRefusal(error)).toBeUndefined();
            await expect(attempt('m-lost')).resolves.toMatchObject({
              state: 'admitted',
            });
          },
          { payer: billed() },
        );
      });

      it('is not ended for a sender that settles its own messages', async () => {
        await withHostSendHarness(
          async ({ route, patchTab, attempt }) => {
            await patchTab({ aiCreditsRouting: CREDITS });
            const error = await thrownBy(route(withCredits('m-other'), window));
            expect(error).toMatchObject({ message: UNKNOWN_OWNER });
            expect(savedSendRefusal(error)).toBeUndefined();
            await expect(attempt('m-other')).resolves.toMatchObject({
              state: 'admitted',
            });
          },
          { payer: billed(), workOwner: () => 'unknown' },
        );
      });
    });

    it.each([
      [
        'an old window that states nothing',
        undefined,
        'billing_choice_missing',
        [],
      ],
      [
        'a composer that showed no source yet',
        { ...SUBSCRIPTION_SHOWN, displayed: 'pending' as const },
        'billing_choice_missing',
        [],
      ],
      [
        'a composer that showed the subscription',
        SUBSCRIPTION_SHOWN,
        'billing_choice_changed',
        ['native'],
      ],
    ])(
      'AI Credits for every chat never bill %s',
      async (_name, shown, reason, asked) => {
        const pay = billed('on');
        await withHostSendHarness(
          async ({ route, binds }) => {
            await expect(
              refusal(route(press('m-mode', shown), window)),
            ).resolves.toMatchObject({ details: { reason } });
            expect([pay.asked, binds]).toEqual([asked, []]);
          },
          { payer: pay },
        );
      },
    );

    it.each([
      [
        'AI Credits',
        { aiCreditsRouting: CREDITS },
        CREDITS_SHOWN,
        'off' as const,
        'aiCredits',
      ],
      [
        '"My subscription", with AI Credits on for every chat',
        { subscriptionBillingOverride: true },
        { ...SUBSCRIPTION_SHOWN, choice: { kind: 'subscription' as const } },
        'on' as const,
        'native',
      ],
    ])(
      'a chat set to %s sends the choice its composer carries, and runs on it',
      async (_name, chosen, shown, mode, paid) => {
        const pay = billed(mode);
        await withHostSendHarness(
          async ({ route, patchTab, binds }) => {
            await patchTab(chosen);
            await expect(
              route(press('m-chosen', shown, chosen), window),
            ).resolves.toEqual({ disposition: 'dispatched' });
            await boundTurn(binds, 'm-chosen');
            expect(pay.asked).toEqual([paid]);
          },
          { payer: pay },
        );
      },
    );

    it.each([
      ['with no statement', undefined, 'host_state_unwired'],
      [
        'its statement does not name',
        SUBSCRIPTION_SHOWN,
        'billing_choice_changed',
      ],
    ])(
      'billing fields %s are refused before anything is written, never dropped',
      async (_name, shown, reason) => {
        const pay = billed();
        await withHostSendHarness(
          async ({ route, patchTab, binds, revision, message }) => {
            await patchTab({ aiCreditsRouting: CREDITS });
            const before = await revision();
            const error: unknown = await route(
              press('m-odd', shown, { aiCreditsRouting: CREDITS }),
              window,
            ).catch((caught: unknown) => caught);
            const typed =
              error instanceof CanopyOperationError
                ? error
                : (error as Error).cause;
            expect(typed).toMatchObject({ payload: { details: { reason } } });
            await expect(revision()).resolves.toBe(before);
            await expect(message('m-odd')).resolves.toBeNull();
            expect([pay.asked, binds]).toEqual([[], []]);
          },
          { payer: pay },
        );
      },
    );

    it("main's own send names itself, and follows the chat's stored choice", async () => {
      const pay = billed();
      await withHostSendHarness(
        async ({ route, patchTab, binds, attempt }) => {
          await patchTab({ aiCreditsRouting: CREDITS });
          await expect(
            route(
              press('m-own', undefined, { initiationSource: 'automation' }),
              {
                caller: featureCaller('usage-resume'),
                trusted: { feature: 'usage-resume', initiator: 'local' },
              },
            ),
          ).resolves.toEqual({ disposition: 'dispatched' });
          await boundTurn(binds, 'm-own');
          expect(pay.asked).toEqual(['aiCredits']);
          await expect(attempt('m-own')).resolves.toMatchObject({
            intent: {
              billing: { from: 'no_composer', sender: 'usage-resume' },
            },
          });
        },
        { payer: pay },
      );
    });

    it('CAN-9912: a hook chat asked for twice under one message id is stored once, as the hook, and runs once', async () => {
      const pay = billed();
      await withHostSendHarness(
        async ({ route, binds, message, stored }) => {
          const start = (): Promise<unknown> =>
            route(press('m-hook', undefined, { initiationSource: 'hook' }), {
              caller: featureCaller('hook-chat'),
              trusted: { feature: 'hook-chat', initiator: 'local' },
            });
          await expect(start()).resolves.toEqual({ disposition: 'dispatched' });
          await boundTurn(binds, 'm-hook');
          await expect(start()).resolves.toEqual({
            disposition: 'already_accepted',
          });
          await expect(message('m-hook')).resolves.toMatchObject({
            userMessageSource: 'hook',
          });
          expect((await stored()).queued).toEqual([]);
          expect(binds).toHaveLength(1);
        },
        { payer: pay },
      );
    });

    it('a turn whose session of AI Credits ends while it is prepared has no route left to post on', async () => {
      const pay = billed();
      const endsAt = Date.now() + 3_600_000;
      pay.clock.now = endsAt - 1;
      const session = {
        active: true,
        scope: 'session' as const,
        activatedAt: 5,
        resetsAt: endsAt,
      };
      await withHostSendHarness(
        async ({ route, patchTab, binds, hosted }) => {
          await patchTab({ aiCreditsRouting: session });
          await route(
            press(
              'm-session',
              {
                from: 'composer',
                displayed: 'ai_credits',
                choice: {
                  kind: 'ai_credits',
                  scope: 'session',
                  activatedAt: 5,
                  resetsAt: endsAt,
                },
              },
              { aiCreditsRouting: session },
            ),
            window,
          );
          const run = await boundTurn(binds, 'm-session');
          await expect(hosted(run)).resolves.toMatchObject({
            leasedRoute: 'ai_credits',
          });
          pay.clock.now = endsAt;
          const ended = await hosted(run);
          expect([ended.leasedRoute, ended.nativeBilling]).toEqual([
            undefined,
            false,
          ]);
        },
        { payer: pay },
      );
    });
  });

  describe('a usage-limit resume that must stay on one account proxy connection (CAN-3166)', () => {
    const CONNECTION = 'proxy-1';
    const ADDRESS = `http://127.0.0.1:41234/codex-gateway/${'c'.repeat(48)}`;
    const PINNED: TrustedHostSend = {
      feature: 'usage-resume',
      initiator: 'local',
      requiredAccountProxyConnectionId: CONNECTION,
    };
    const trusted = { caller: featureCaller('usage-resume'), trusted: PINNED };
    const MODELS = { claude: 'claude-native', codex: 'gpt-native' } as const;
    type Provider = keyof typeof MODELS;
    const resume = (
      userMessageId: string,
      provider: Provider = 'claude',
    ): ChatSendMessageRequest =>
      press(userMessageId, undefined, {
        providerType: provider,
        model: MODELS[provider],
        initiationSource: 'automation',
        resumesInterruptedTurn: true,
      });
    const leased = (
      { binding }: AttestRequest,
      accountProxyConnectionId: string | undefined,
    ): WorkerAgentHostResult => ({
      status: 'turnCredential.attested',
      attestation: {
        attestationId: randomUUID(),
        binding,
        profile: 'default',
        claudeRouting: {
          route: 'account_proxy',
          quota: 'clear',
          userCredential: false,
          nativeAccountChangedAtMs: null,
          modAdmission: false,
          modSurface: false,
        },
        lease: {
          leaseId: randomUUID(),
          envOverride: {
            ANTHROPIC_BASE_URL: ADDRESS,
            ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
            ANTHROPIC_API_KEY: '',
          },
          ...(accountProxyConnectionId !== undefined && {
            accountProxyConnectionId,
          }),
        },
      },
    });
    interface ProxyPayer extends HarnessPayer {
      readonly requests: AttestRequest[];
      answer: (request: AttestRequest) => WorkerAgentHostResult;
    }
    const proxied = (): ProxyPayer => {
      const requests: AttestRequest[] = [];
      const payer: ProxyPayer = {
        preferences: {
          aiCreditsRoutingMode: 'off',
          accountProxyEnabled: true,
          accountProxyConnection: { id: CONNECTION },
        },
        now: () => NOW,
        asked: [],
        requests,
        answer: (request) =>
          leased(request, request.requiredAccountProxyConnectionId),
        vouch: (request) => {
          requests.push(request);
          return payer.answer(request);
        },
      };
      return payer;
    };
    const reasonOf = async (promise: Promise<unknown>): Promise<unknown> =>
      (await refusal(promise)).details?.reason;
    const expectPinned = (run: WorkerAgentTurnRunParams): void => {
      expect(run.launch?.billing.requiredAccountProxyConnectionId).toBe(
        CONNECTION,
      );
      expect(run.launch?.routing).toMatchObject({
        route: 'account_proxy',
        accountProxyConnectionId: CONNECTION,
      });
    };

    it('a Claude resume runs once on its connection, and the same message sent again starts nothing', async () => {
      const pay = proxied();
      await withHostSendHarness(
        async ({ route, binds, hosted, attempt }) => {
          await expect(route(resume('m-pinned'), trusted)).resolves.toEqual({
            disposition: 'dispatched',
          });
          const run = await boundTurn(binds, 'm-pinned');
          expectPinned(run);
          expect(pay.requests).toEqual([
            expect.objectContaining({
              requiredAccountProxyConnectionId: CONNECTION,
              binding: expect.objectContaining({
                provider: 'claude',
                route: 'accountProxy',
              }) as unknown,
            }),
          ]);
          await expect(attempt('m-pinned')).resolves.toMatchObject({
            requiredAccountProxyConnectionId: CONNECTION,
          });
          await expect(hosted(run)).resolves.toMatchObject({
            leasedRoute: 'account_proxy',
            leasedConnectionId: CONNECTION,
          });
          await expect(route(resume('m-pinned'), trusted)).resolves.toEqual({
            disposition: 'already_accepted',
          });
          expect(binds).toHaveLength(1);
        },
        { payer: pay, appConnections: true },
      );
    });

    it('a resume of another agent starts nothing, asks for no payer and says it cannot use the connection here', async () => {
      const pay = proxied();
      await withHostSendHarness(
        async ({ route, binds }) => {
          await expect(
            refusal(route(resume('m-codex', 'codex'), trusted)),
          ).resolves.toMatchObject({
            details: { reason: 'billing_pinned_connection_unserved' },
            message:
              'This resume runs on an account proxy connection, which this chat cannot use here yet.',
          });
          expect([pay.asked, binds]).toEqual([[], []]);
        },
        { payer: pay, providerType: 'codex' },
      );
    });

    it.each([
      ['another connection', 'proxy-2'],
      ['no connection', undefined],
    ])(
      'a lease that names %s starts nothing and asks for no other payer',
      async (_name, named) => {
        const pay = proxied();
        pay.answer = (request): WorkerAgentHostResult => leased(request, named);
        await withHostSendHarness(
          async ({ route, binds }) => {
            expect(await reasonOf(route(resume('m-other'), trusted))).toBe(
              'billing_pinned_connection_unavailable',
            );
            expect([pay.asked, binds]).toEqual([['accountProxy'], []]);
          },
          { payer: pay },
        );
      },
    );

    it('each reason the app refuses with is what the person reads, and leaves no turn', async () => {
      const pay = proxied();
      await withHostSendHarness(
        async ({ route, binds, attempt }) => {
          const reasons = Object.keys(
            CORE_CHAT_PINNED_RESUME_MESSAGES,
          ) as CoreChatPinnedResumeRefusal[];
          for (const [index, reason] of reasons.entries()) {
            const id = `m-refused-${index}`;
            pay.answer = (): WorkerAgentHostResult => ({
              status: 'failure',
              message: 'No.',
              reason,
            });
            await expect(
              refusal(route(resume(id), trusted)),
            ).resolves.toMatchObject({
              details: { reason },
              message: CORE_CHAT_PINNED_RESUME_MESSAGES[reason],
            });
            await expect(attempt(id)).resolves.toMatchObject({
              state: 'stopped',
            });
          }
          expect(binds).toEqual([]);
        },
        { payer: pay },
      );
    });

    it('a refused reply resumes once, under its next message, when what refused it changed', async () => {
      const pay = proxied();
      const vouches = pay.answer;
      pay.answer = (): WorkerAgentHostResult => ({
        status: 'failure',
        message: 'No.',
        reason: 'billing_pinned_connection_own_login',
      });
      await withHostSendHarness(
        async ({ route, binds }) => {
          await refusal(route(resume('m-first'), trusted));
          pay.answer = vouches;
          expect(await reasonOf(route(resume('m-first'), trusted))).toBe(
            'replay_never_ran',
          );
          expect(binds).toEqual([]);
          await route(resume('m-second'), trusted);
          expectPinned(await boundTurn(binds, 'm-second'));
          expect(binds).toHaveLength(1);
        },
        { payer: pay },
      );
    });

    it.each([
      [
        'to AI Credits',
        {
          aiCreditsRouting: {
            active: true,
            scope: 'persistent',
            activatedAt: 5,
          },
        },
        {},
        'billing_pinned_connection_ai_credits',
      ],
      [
        'off the account proxy',
        {},
        { accountProxyEnabled: false },
        'billing_pinned_connection_unavailable',
      ],
    ] as const)(
      'a chat moved %s after the send starts nothing and asks for no payer',
      async (_name, patch, preferences, reason) => {
        const pay = proxied();
        await withHostSendHarness(
          async ({ route, binds, patchTab }) => {
            expect(
              await reasonOf(
                route(resume('m-moved'), {
                  ...trusted,
                  beforeLaunch: async () => {
                    Object.assign(pay.preferences, preferences);
                    await patchTab(patch);
                  },
                }),
              ),
            ).toBe(reason);
            expect([pay.asked, binds]).toEqual([[], []]);
          },
          { payer: pay },
        );
      },
    );

    it('a chat moved to an Ollama model starts nothing on it', async () => {
      const pay = proxied();
      await withHostSendHarness(
        async ({ route, binds }) => {
          expect(
            await reasonOf(
              route(
                { ...resume('m-ollama'), model: 'ollama-qwen3:8b' },
                trusted,
              ),
            ),
          ).toBe('billing_pinned_connection_unavailable');
          expect([pay.asked, binds]).toEqual([[], []]);
        },
        { payer: pay },
      );
    });

    it('a chat on its own Claude login starts nothing on that login', async () => {
      const pay = proxied();
      await withHostSendHarness(
        async ({ route, binds }) => {
          expect(await reasonOf(route(resume('m-login'), trusted))).toBe(
            'billing_pinned_connection_own_login',
          );
          expect([pay.asked, binds]).toEqual([[], []]);
        },
        { payer: pay, ownLogin: true },
      );
    });

    describe('a resume the person stopped and resumed', () => {
      const SHOWN = {
        from: 'composer' as const,
        displayed: 'account_proxy' as const,
        choice: { kind: 'default' as const },
      };
      const stopped = async (
        { route, binds, call, attempt, patchTab }: Harness,
        id: string,
      ): Promise<(billing?: object) => Promise<unknown>> => {
        await route(resume(id), trusted);
        const { turnRunId } = await boundTurn(binds, id);
        await patchTab({ lastAcceptedUserMessageId: id });
        const { attemptRef, admissionGeneration } = (await attempt(id)) as {
          attemptRef: string;
          admissionGeneration: number;
        };
        const scope = {
          workspaceId: WORKSPACE_ID,
          worktreeId: WORKTREE_UUID,
        };
        await expect(
          call(
            'core.chat.turn.cancel',
            {
              chatId: CHAT_ID,
              reason: 'user',
              attempt: {
                scope,
                messageId: id,
                eventNamespace: 'initial',
                attemptRef,
                admissionGeneration,
                turnRunId,
                stopRequestId: `stop-${id}`,
              },
            },
            true,
          ),
        ).resolves.toMatchObject({
          attemptStop: 'stopped',
          resumableTurn: { userMessageId: id },
        });
        return (billing) =>
          call(
            'core.chat.turn.resume',
            {
              scope,
              chatId: CHAT_ID,
              userMessageId: id,
              ...(billing && { billing }),
            },
            true,
          );
      };

      it.each([
        ['the app states nothing', undefined],
        ['the composer shows the account proxy', SHOWN],
      ])('stays on its connection when %s', async (_name, billing) => {
        const pay = proxied();
        await withHostSendHarness(
          async (harness) => {
            const again = await stopped(harness, 'm-stopped');
            await expect(again(billing)).resolves.toMatchObject({
              disposition: 'dispatched',
            });
            const runs = harness.binds.map(([params]) => params);
            expect(runs.map(({ turnId }) => turnId)).toEqual([
              'm-stopped',
              'm-stopped',
            ]);
            for (const run of runs) expectPinned(run);
            expect(
              pay.requests.map(
                (request) => request.requiredAccountProxyConnectionId,
              ),
            ).toEqual([CONNECTION, CONNECTION]);
          },
          { payer: pay, stoppable: true },
        );
      });

      it.each([
        [
          'AI Credits',
          async (_pay: ProxyPayer, harness: Harness): Promise<void> => {
            await harness.patchTab({
              aiCreditsRouting: {
                active: true,
                scope: 'persistent',
                activatedAt: 5,
              },
            });
          },
        ],
        [
          'another connection',
          (pay: ProxyPayer): Promise<void> => {
            pay.answer = (request): WorkerAgentHostResult =>
              leased(request, 'proxy-2');
            return Promise.resolve();
          },
        ],
      ])('is refused once the chat would run on %s', async (_name, move) => {
        const pay = proxied();
        await withHostSendHarness(
          async (harness) => {
            const again = await stopped(harness, 'm-stopped');
            await move(pay, harness);
            await expect(again()).resolves.toMatchObject({
              disposition: 'failed',
            });
            expect(harness.binds).toHaveLength(1);
            expect(new Set(pay.asked)).toEqual(new Set(['accountProxy']));
          },
          { payer: pay, stoppable: true },
        );
      });
    });

    describe('without a pinned connection, from the app itself', () => {
      type Reason = NonNullable<ChatSendMessageRequest['autoResume']>['reason'];
      const own = (
        id: string,
        provider: Provider,
        reason: Reason = 'usage_limit',
      ): ChatSendMessageRequest => ({
        ...resume(id, provider),
        autoResume: {
          reason,
          resumesUserMessageId: 'm-paused',
          resendsUserMessage: false,
        },
      });

      it.each([
        ['claude', 'usage_limit'],
        ['codex', 'usage_limit'],
        ['claude', 'app_shutdown'],
        ['codex', 'app_shutdown'],
        ['codex', 'provider_sign_in'],
        ['claude', 'auth_recovery'],
        ['codex', 'auth_recovery'],
      ] as const)(
        'a %s %s resume runs once, and the same message sent again starts nothing',
        async (provider, reason) => {
          await withHostSendHarness(
            async ({ usageResume, binds, message, attempt }) => {
              await expect(
                usageResume(own('m-own', provider, reason)),
              ).resolves.toBe(true);
              const run = await boundTurn(binds, 'm-own');
              expect(
                run.launch?.billing.requiredAccountProxyConnectionId,
              ).toBeNull();
              await expect(attempt('m-own')).resolves.not.toHaveProperty(
                'requiredAccountProxyConnectionId',
              );
              await expect(message('m-own')).resolves.toMatchObject({
                userMessageSource: 'auto_resume',
                autoResume: { reason },
              });
              await usageResume(own('m-own', provider, reason));
              expect(binds).toHaveLength(1);
            },
            {
              appConnections: true,
              providerType: provider,
              ...(reason === 'provider_sign_in' || reason === 'auth_recovery'
                ? { pausedOn: 'me@example.com' }
                : provider === 'claude' && { payer: proxied() }),
            },
          );
        },
      );

      it('does not send a pinned Codex resume with an access token from Settings', async () => {
        const paths =
          await import('@canopy/execution-engine/pipelines/config-paths');
        const { CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE } =
          await import('@canopy/protocol/canopy-core');
        await withHostSendHarness(
          async ({ usageResume, binds, message }) => {
            const env = jest
              .spyOn(paths, 'getEnhancedEnv')
              .mockReturnValue({ CODEX_ACCESS_TOKEN: 'other' });
            try {
              await expect(
                usageResume(own('m-pinned', 'codex', 'provider_sign_in')),
              ).rejects.toThrow(CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE);
              await expect(message('m-pinned')).resolves.toBeNull();
              expect(binds).toEqual([]);
            } finally {
              env.mockRestore();
            }
          },
          {
            appConnections: true,
            providerType: 'codex',
            pausedOn: 'me@example.com',
          },
        );
      });

      it('the same request without the app’s own mark saves and starts nothing', async () => {
        await withHostSendHarness(
          async ({ usageResume, binds, message }) => {
            await expect(
              refusal(usageResume(own('m-other', 'codex'), false)),
            ).resolves.toMatchObject({
              details: { reason: 'host_send_unwired' },
            });
            await expect(message('m-other')).resolves.toBeNull();
            expect(binds).toEqual([]);
          },
          { appConnections: true },
        );
      });

      it('does not move a subscription reply to credits after a restart', async () => {
        const pay: HarnessPayer = {
          preferences: { aiCreditsRoutingMode: 'off' },
          now: () => NOW,
          asked: [],
        };
        await withHostSendHarness(
          async ({ route, usageResume, binds, finish, settled, patchTab }) => {
            await route(
              press('m-paused', {
                from: 'composer',
                displayed: 'subscription',
                choice: { kind: 'default' },
              }),
              { caller: WINDOW_CALLER },
            );
            await boundTurn(binds, 'm-paused');
            expect(pay.asked).toEqual(['native']);
            finish('m-paused');
            await settled();
            await patchTab({
              aiCreditsRouting: {
                active: true,
                scope: 'persistent',
                activatedAt: 5,
              },
            });
            await expect(
              reasonOf(usageResume(own('m-resume', 'claude', 'app_shutdown'))),
            ).resolves.toBe('billing_choice_changed');
            expect(pay.asked).toEqual(['native']);
            expect(binds).toHaveLength(1);
          },
          { payer: pay },
        );
      });

      describe('and the chat’s tools', () => {
        const withTools = (
          id: string,
          provider: Provider = 'codex',
        ): ChatSendMessageRequest => ({
          ...own(id, provider, 'app_shutdown'),
          deferredToolsAllowed: true,
        });
        const NO_TOOLS = { deferredToolsAllowed: false };
        const TOOLS_WENT_OFF =
          "This chat's tools were turned off as it started. Resume it again.";
        const toolsOf = (run: WorkerAgentTurnRunParams): unknown =>
          run.launch?.capabilities.deferredToolsAllowed;

        it('stay on for a chat that allows them', async () => {
          await withHostSendHarness(
            async ({ usageResume, binds, consumed }) => {
              await usageResume(withTools('m-tools'));
              expect(toolsOf(await boundTurn(binds, 'm-tools'))).toBe(true);
              expect(consumed).toEqual(['m-tools']);
            },
          );
        });

        it('stay off when the interrupted turn had them off and the chat now allows more', async () => {
          await withHostSendHarness(
            async ({
              route,
              usageResume,
              binds,
              finish,
              settled,
              patchTab,
            }) => {
              await route(
                request('m-paused', {
                  initiationSource: 'user',
                  model: MODELS.codex,
                  deferredToolsAllowed: false,
                  approvalMode: 'ask',
                }),
                { caller: WINDOW_CALLER },
              );
              const first = await boundTurn(binds, 'm-paused');
              expect(toolsOf(first)).toBe(false);
              expect(first.launch?.approval.mode).toBe('ask');
              finish('m-paused');
              await settled();
              await patchTab({
                deferredToolsAllowed: true,
                approvalMode: 'full-access',
              });
              await usageResume({
                ...withTools('m-resume'),
                approvalMode: 'full-access',
              });
              const resumed = await boundTurn(binds, 'm-resume');
              expect([toolsOf(resumed), resumed.launch?.approval.mode]).toEqual(
                [false, 'ask'],
              );
            },
          );
        });

        it('are left out when they went off before its agent started', async () => {
          await withHostSendHarness(
            async ({ usageResume, binds, consumed, patchTab }) => {
              await usageResume(withTools('m-tools'), true, () =>
                patchTab(NO_TOOLS),
              );
              expect(toolsOf(await boundTurn(binds, 'm-tools'))).toBe(false);
              expect(consumed).toEqual(['m-tools']);
            },
          );
        });

        it('are not taken over from an agent that still runs with them', async () => {
          await withHostSendHarness(
            async ({ usageResume, binds, keptClaude, patchTab }) => {
              const spies = [
                jest.spyOn(keptClaude, 'takeLiveRun').mockReturnValue(true),
                jest.spyOn(keptClaude, 'hasLiveWork').mockReturnValue(true),
                jest.spyOn(keptClaude, 'liveSettings').mockReturnValue({
                  reusable: true,
                  cwdRootId: 'root-a',
                  model: null,
                  thinkingLevel: null,
                  fullAccess: false,
                  planMode: false,
                  deferredToolsAllowed: true,
                  pluginIds: [],
                  account: undefined,
                }),
              ];
              try {
                await usageResume(withTools('m-tools', 'claude'), true, () =>
                  patchTab(NO_TOOLS),
                );
                const run = await boundTurn(binds, 'm-tools');
                expect(toolsOf(run)).toBe(false);
              } finally {
                for (const spy of spies) spy.mockRestore();
              }
            },
            { payer: proxied() },
          );
        });

        it('that go off right before its message is handed over keep it back, and the next message runs without them', async () => {
          await withHostSendHarness(
            async ({
              usageResume,
              binds,
              consumed,
              patchTab,
              afterBind,
              attempt,
              stored,
            }) => {
              afterBind(() => patchTab(NO_TOOLS));
              await expect(
                refusal(usageResume(withTools('m-tools'))),
              ).resolves.toMatchObject({
                message: TOOLS_WENT_OFF,
                details: { reason: 'harness_unavailable' },
              });
              expect(toolsOf(await boundTurn(binds, 'm-tools'))).toBe(true);
              expect(consumed).toEqual([]);
              await expect(attempt('m-tools')).resolves.toMatchObject({
                state: 'rejected',
              });
              expect((await stored()).all).toContain(TOOLS_WENT_OFF);
              afterBind(undefined);
              expect(await reasonOf(usageResume(withTools('m-tools')))).toBe(
                'replay_never_ran',
              );
              await usageResume(withTools('m-next'));
              expect(toolsOf(await boundTurn(binds, 'm-next'))).toBe(false);
              expect(consumed).toEqual(['m-next']);
            },
          );
        });

        it('are read again for a resume that waited behind another turn', async () => {
          await withHostSendHarness(
            async ({
              usageResume,
              leaveWaitingResume,
              binds,
              stored,
              patchTab,
              afterBind,
              finish,
              settled,
              consumed,
              attempt,
            }) => {
              await usageResume(own('m-running', 'codex'));
              await boundTurn(binds, 'm-running');
              await leaveWaitingResume(() => usageResume(withTools('m-waits')));
              expect((await stored()).queued).toEqual(['m-waits']);
              const claims: Record<string, unknown>[] = [];
              afterBind(async () => {
                claims.push(
                  (await attempt('m-waits')) as Record<string, unknown>,
                );
                expect(consumed).toEqual(['m-running']);
                if (claims.length === 1) await patchTab(NO_TOOLS);
              });
              finish('m-running');
              for (let tries = 0; !consumed.includes('m-waits'); tries += 1) {
                if (tries === 1_000)
                  throw new Error('Expected the waiting message to run');
                await new Promise<void>((resolve) => setTimeout(resolve, 20));
              }
              finish('m-waits');
              await settled();
              const runs = binds.filter(([run]) => run.turnId === 'm-waits');
              expect(runs.map(([run]) => toolsOf(run))).toEqual([true, false]);
              const [first, second] = claims;
              expect(claims).toHaveLength(2);
              expect(first?.queueEntryId).toEqual(expect.any(String));
              expect(second).toMatchObject({
                state: 'claimed',
                queueEntryId: first?.queueEntryId,
                admissionGeneration: Number(first?.admissionGeneration) + 1,
              });
              expect(second?.attemptRef).not.toBe(first?.attemptRef);
              expect(consumed).toEqual(['m-running', 'm-waits']);
            },
          );
        });
      });

      it('a refused reply starts nothing, and resumes once under its next message', async () => {
        const pay = proxied();
        const vouches = pay.answer;
        pay.answer = (): WorkerAgentHostResult => ({
          status: 'failure',
          message: 'No.',
        });
        await withHostSendHarness(
          async ({ usageResume, binds, attempt }) => {
            expect(await reasonOf(usageResume(own('m-first', 'claude')))).toBe(
              'billing_account_proxy_unavailable',
            );
            await expect(attempt('m-first')).resolves.toMatchObject({
              state: 'stopped',
            });
            pay.answer = vouches;
            expect(await reasonOf(usageResume(own('m-first', 'claude')))).toBe(
              'replay_never_ran',
            );
            expect(binds).toEqual([]);
            await usageResume(own('m-second', 'claude'));
            await boundTurn(binds, 'm-second');
            expect(binds).toHaveLength(1);
          },
          { payer: pay, appConnections: true },
        );
      });

      it.each([
        ['a chat', WORKSPACE_ID, 1],
        ['a Bot', 'app-advisor', 0],
      ])(
        'withdraws a refused resume of %s, where the app sends the next one, but leaves a Bot’s alone',
        async (_name, projectId, withdrawals) => {
          const stop = jest.fn(() =>
            Promise.resolve({ attemptStop: 'stopped' } as never),
          );
          await expect(
            reasonOf(
              routeChatSendToDaemon(
                { ...own('m-refused', 'codex'), projectId },
                {
                  caller: () => featureCaller('usage-resume'),
                  trustedHostSend: {
                    feature: 'usage-resume',
                    initiator: 'local',
                  },
                  send: ({ commandId, messageId }) =>
                    Promise.resolve({
                      commandId,
                      messageId,
                      revision: 1,
                      outcome: 'applied',
                      launchReceipt: {
                        attemptRef: 'attempt-1',
                        admissionGeneration: 1,
                      },
                    }),
                  writes: {
                    launch: (_params, launching) => {
                      launching.markDispatched();
                      return Promise.reject(
                        new CanopyOperationError({
                          kind: 'failed_precondition',
                          code: 'core.chat.turn.launch.refused',
                          message: 'No.',
                          details: { reason: 'cwd_unbound' },
                          retry: { kind: 'never' },
                        }),
                      );
                    },
                  },
                  stop,
                  assertCanRun: () => Promise.resolve(),
                  findWorkerRoot: () => Promise.resolve({ id: 'root-a' }),
                  resolveCwd: () => '/unused',
                  approvalRevision: () => 0,
                  route: () => 'daemon',
                  platform: () => 'win32',
                  servesBilling: () => Promise.resolve(false),
                },
              ),
            ),
          ).resolves.toBe('cwd_unbound');
          expect(stop).toHaveBeenCalledTimes(withdrawals);
        },
      );

      it.each([
        [CORE_CHAT_RESUME_BUSY_REASON, 'ChatTurnBusyError'],
        ['another_reason', 'CanopyOperationError'],
      ])(
        'CAN-9909: tells a resume refused for %s with %s',
        async (reason, name) => {
          await expect(
            routeChatSendToDaemon(own('m-refused', 'codex'), {
              caller: () => featureCaller('usage-resume'),
              trustedHostSend: { feature: 'usage-resume', initiator: 'local' },
              send: () =>
                Promise.reject(
                  new CanopyOperationError({
                    kind: 'capability_unavailable',
                    message: 'No.',
                    details: { reason },
                    retry: { kind: 'never' },
                  }),
                ),
              assertCanRun: () => Promise.resolve(),
              findWorkerRoot: () => Promise.resolve({ id: 'root-a' }),
              resolveCwd: () => '/unused',
              approvalRevision: () => 0,
              route: () => 'daemon',
              platform: () => 'win32',
              servesBilling: () => Promise.resolve(false),
            }),
          ).rejects.toMatchObject({ name });
        },
      );

      it('CAN-9909: a resume sent while another turn runs is given back as busy, and nothing of it is saved', async () => {
        await withHostSendHarness(
          async ({ usageResume, binds, stored }) => {
            await usageResume(own('m-running', 'codex'));
            await boundTurn(binds, 'm-running');
            for (let tries = 0; tries < 2; tries += 1)
              await expect(
                usageResume(own('m-waits', 'codex')),
              ).rejects.toMatchObject({ name: 'ChatTurnBusyError' });
            const saved = await stored();
            expect(saved.queued).toEqual([]);
            expect(JSON.stringify(saved)).not.toContain('m-waits');
            expect(binds).toHaveLength(1);
          },
          { appConnections: true },
        );
      });
    });

    it('a busy chat gives the resume back instead of queueing it', async () => {
      const pay = proxied();
      await withHostSendHarness(
        async ({ route, binds, stored }) => {
          await route(resume('m-running'), trusted);
          await boundTurn(binds, 'm-running');
          await expect(route(resume('m-busy'), trusted)).rejects.toMatchObject({
            name: 'ChatTurnBusyError',
          });
          expect((await stored()).queued).toEqual([]);
          expect(binds).toHaveLength(1);
        },
        { payer: pay },
      );
    });

    it('a resume left in the queue keeps its connection over a core-daemon restart, and is refused once the connection is gone', async () => {
      const pay = proxied();
      await withHostSendHarness(
        async ({ route, binds, stored, attempt, restart, launchQueued }) => {
          await route(resume('m-running'), trusted);
          await boundTurn(binds, 'm-running');
          await expect(
            route(resume('m-queued'), {
              ...trusted,
              afterSend: () => {
                throw new Error('The app quit.');
              },
            }),
          ).rejects.toThrow('The app quit.');
          expect((await stored()).queued).toEqual(['m-queued']);
          pay.answer = (): WorkerAgentHostResult => ({
            status: 'failure',
            message: 'No.',
            reason: 'billing_pinned_connection_elsewhere',
          });
          await restart();
          const { all } = await stored();
          expect(all).toContain(
            `"requiredAccountProxyConnectionId":"${CONNECTION}"`,
          );
          await expect(attempt('m-queued')).resolves.toMatchObject({
            requiredAccountProxyConnectionId: CONNECTION,
          });
          await launchQueued('m-queued').catch(() => undefined);
          await expect(attempt('m-queued')).resolves.toMatchObject({
            state: 'rejected',
            reason: 'billing_pinned_connection_elsewhere',
          });
          expect(pay.requests.at(-1)).toMatchObject({
            requiredAccountProxyConnectionId: CONNECTION,
          });
          expect(binds).toHaveLength(1);
        },
        { payer: pay },
      );
    });

    describe('a resume in the queue whose launch attempt is made again', () => {
      const WAITS = 'm-waits';
      const scope = { workspaceId: WORKSPACE_ID, worktreeId: WORKTREE_UUID };
      const refOf = async ({ attempt }: Harness): Promise<unknown> =>
        ((await attempt(WAITS)) as Record<string, unknown>).attemptRef;
      const runsOf = ({ binds }: Harness): WorkerAgentTurnRunParams[] =>
        binds.flatMap(([params]) => (params.turnId === WAITS ? [params] : []));
      const connectionsOf = (harness: Harness): unknown[] =>
        runsOf(harness).map(
          ({ launch }) => launch?.billing.requiredAccountProxyConnectionId,
        );
      const waiting = async (harness: Harness): Promise<void> => {
        await harness.route(resume('m-running'), trusted);
        await boundTurn(harness.binds, 'm-running');
        await expect(
          harness.route(resume(WAITS), {
            ...trusted,
            afterSend: () => {
              throw new Error('The app quit.');
            },
          }),
        ).rejects.toThrow('The app quit.');
        expect((await harness.stored()).queued).toEqual([WAITS]);
      };
      const runningEnds = async ({
        finish,
        repository,
      }: Harness): Promise<void> => {
        finish('m-running');
        for (let tries = 0; tries < 250; tries += 1) {
          const { runtimeByChatId } = await repository.getState(SCOPE, {
            chatIds: [CHAT_ID],
          });
          const active = runtimeByChatId[CHAT_ID]?.activeTurn?.userMessageId;
          if (active !== 'm-running') return;
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
        }
        throw new Error('Expected the running turn to end');
      };
      const putBack = async (harness: Harness): Promise<void> => {
        harness.holdHandOvers(true);
        await runningEnds(harness);
        const taken = harness.launchQueued(WAITS).catch(() => undefined);
        await boundTurn(harness.binds, WAITS);
        await harness.restart();
        await taken;
        harness.holdHandOvers(false);
        await harness.returnTaken();
        expect((await harness.stored()).queued).toEqual([WAITS]);
      };
      const parked = async (harness: Harness): Promise<void> => {
        const { attemptRef, admissionGeneration, intent } =
          (await harness.attempt(WAITS)) as Record<string, unknown>;
        await expect(
          harness.call(
            'core.chat.turn.launch',
            {
              scope,
              chatId: CHAT_ID,
              messageId: WAITS,
              receipt: { attemptRef, admissionGeneration },
              launchRequestId: 'launch-waits',
              intent,
              revision: CORE_CHAT_TURN_LAUNCH_BILLING_REVISION,
              _meta: { idempotencyKey: 'launch-waits' },
            },
            true,
          ),
        ).resolves.toMatchObject({ disposition: 'parked' });
      };
      const startsAgain = async (
        harness: Harness,
        again: (harness: Harness) => Promise<void>,
      ): Promise<void> => {
        if (again === parked) await runningEnds(harness);
        await harness.launchQueued(WAITS).catch(() => undefined);
        for (let tries = 0; tries < 250; tries += 1) {
          const { state } = (await harness.attempt(WAITS)) as Record<
            string,
            unknown
          >;
          if (state === 'accepted' || state === 'rejected') return;
          await new Promise<void>((resolve) => setTimeout(resolve, 20));
        }
        throw new Error('Expected the waiting message to start or be refused');
      };
      const AGAIN = [
        ['core-daemon put back in the queue after a restart', putBack],
        ['was parked behind a running turn', parked],
      ] as const;

      it.each(AGAIN)(
        'CAN-3166: one that %s still runs on its own connection',
        async (_name, again) => {
          const pay = proxied();
          await withHostSendHarness(
            async (harness) => {
              await waiting(harness);
              const first = await refOf(harness);
              await again(harness);
              const before = runsOf(harness).length;
              await startsAgain(harness, again);
              await expect(harness.attempt(WAITS)).resolves.toMatchObject({
                state: 'accepted',
              });
              expect(await refOf(harness)).not.toBe(first);
              const runs = runsOf(harness);
              expect(runs).toHaveLength(before + 1);
              for (const run of runs) expectPinned(run);
              expect(
                new Set(
                  pay.requests.map(
                    (request) => request.requiredAccountProxyConnectionId,
                  ),
                ),
              ).toEqual(new Set([CONNECTION]));
            },
            { payer: pay },
          );
        },
      );

      it.each(AGAIN)(
        'CAN-3166: one that %s is refused, and asks for no other payer, once its connection is gone',
        async (_name, again) => {
          const pay = proxied();
          await withHostSendHarness(
            async (harness) => {
              await waiting(harness);
              await again(harness);
              const before = connectionsOf(harness);
              const vouches = pay.answer;
              pay.answer = (request): WorkerAgentHostResult =>
                request.requiredAccountProxyConnectionId === undefined
                  ? vouches(request)
                  : {
                      status: 'failure',
                      message: 'No.',
                      reason: 'billing_pinned_connection_elsewhere',
                    };
              await startsAgain(harness, again);
              expect(connectionsOf(harness)).toEqual(before);
              await expect(harness.attempt(WAITS)).resolves.toMatchObject({
                state: 'rejected',
                reason: 'billing_pinned_connection_elsewhere',
              });
              expect(pay.requests.at(-1)).toMatchObject({
                requiredAccountProxyConnectionId: CONNECTION,
              });
              expect(new Set(pay.asked)).toEqual(new Set(['accountProxy']));
            },
            { payer: pay },
          );
        },
      );
    });

    it('nobody but the usage resume of the app can name a connection', async () => {
      const pay = proxied();
      await withHostSendHarness(
        async ({ route, dispatch, call, binds, message }) => {
          const params = (
            messageId: string,
            feature = 'usage-resume',
          ): Record<string, unknown> => {
            const commandId = chatSendCommandId(CHAT_ID, messageId, (text) =>
              createHash('sha256').update(text).digest('hex'),
            );
            return {
              scope: { workspaceId: WORKSPACE_ID, worktreeId: WORKTREE_UUID },
              commandId,
              _meta: { idempotencyKey: commandId },
              chatId: CHAT_ID,
              messageId,
              text: 'Go on',
              hostSend: {
                feature,
                initiationSource: 'automation',
                resumesInterruptedTurn: true,
                requiredAccountProxyConnectionId: CONNECTION,
              },
            };
          };
          for (const caller of [WINDOW_CALLER, featureCaller('usage-resume')])
            await expect(dispatch(params('m-window'), caller)).rejects.toThrow(
              CanopyOperationError,
            );
          await expect(
            call('core.chat.message.send', params('m-remote'), false),
          ).rejects.toMatchObject({
            payload: { details: { reason: 'host_send_untrusted' } },
          });
          expect(
            await reasonOf(
              route(resume('m-watcher'), {
                caller: featureCaller('watcher-delivery'),
                trusted: { ...PINNED, feature: 'watcher-delivery' },
              }),
            ),
          ).toBe('account_proxy_unwired');
          await expect(
            call(
              'core.chat.message.send',
              {
                ...params('m-workflow'),
                scope: {
                  workspaceId: PIPELINE_EDITOR_PROJECT_ID,
                  worktreeId: 'wf-0a1b2c3d-1111-4111-8111-000000000001',
                },
              },
              true,
            ),
          ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
          for (const id of ['m-window', 'm-remote', 'm-watcher'])
            await expect(message(id)).resolves.toBeNull();
          expect([pay.asked, binds]).toEqual([[], []]);
        },
        { payer: pay },
      );
    });
  });

  describe('a follow-up whose waiting turn the worker would refuse for who pays (CAN-9908 row 417)', () => {
    type Billing = DaemonFactsModule.DaemonChatTurnFactPreferences;
    const NATIVE: Billing = { aiCreditsRoutingMode: 'off' };
    const typed = (
      userMessageId: string,
      extra: Partial<ChatSendMessageRequest> = {},
    ): ChatSendMessageRequest =>
      request(userMessageId, {
        providerType: 'claude',
        model: 'claude-sonnet-4-6',
        initiationSource: 'user',
        deferredToolsAllowed: false,
        ...extra,
      });
    const window = { caller: WINDOW_CALLER };

    let takesOffers: jest.SpyInstance<boolean, []>;
    beforeEach(() => {
      takesOffers = jest
        .spyOn(offerWire, 'takesMainHostedOffers', 'get')
        .mockReturnValue(false);
    });
    afterEach(() => {
      takesOffers.mockRestore();
    });

    it('CAN-9909: goes back to the composer, and leaves the queue, when the chat becomes stricter while it is saved', async () => {
      await withHostSendHarness(
        async ({ route, binds, stored }) => {
          await route(typed('m-first'), window);
          await boundTurn(binds, 'm-first');
          try {
            await expect(
              route(
                typed('m-next', {
                  sendWhileRunning: 'queue',
                  approvalMode: 'auto',
                }),
                {
                  ...window,
                  afterSend: () =>
                    beginApprovalModeTransition(
                      WORKSPACE_ID,
                      WORKTREE_UUID,
                      CHAT_ID,
                      'ask',
                    ),
                },
              ),
            ).rejects.toMatchObject({ name: 'WorkflowChatSendRefusedError' });
          } finally {
            clearLiveApprovalMode(WORKSPACE_ID, WORKTREE_UUID, CHAT_ID);
          }
          const { all, queued } = await stored();
          expect(queued).toEqual([]);
          expect(all).not.toContain('Prompt m-next');
          expect(binds).toHaveLength(1);
        },
        { providerType: 'claude', billing: () => NATIVE },
      );
    });
  });
}
