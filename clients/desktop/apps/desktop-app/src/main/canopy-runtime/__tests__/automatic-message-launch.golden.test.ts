import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { buildUserMessage } from '@canopy/core-runtime/node/chat/state/services/chat-user-prompt-record';
import { DEFAULT_PREFERENCES } from '@canopy/core-runtime/node/preferences/domain/defaults';
import { createDefaultEnvironmentConfig } from '@canopy/desktop-shared/lib/user-environment';
import type {
  ChatSendMessageRequest,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import {
  claudeHomeMcp,
  claudePartsLeftOut,
  withClaudeProjectSettings,
} from '@canopy/execution-engine/node/agent-host/daemon-host/claude-project-settings';
import type { WorkerAgentTurnCapabilities } from '@canopy/protocol/canopy-core';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';
import {
  installClaudePlugin,
  OWN_PLUGIN,
} from '../../../../../core-daemon/src/__tests__/claude-turn-fixtures';
import { daemonClaudePlanIsolation } from '../../../../../core-daemon/src/agent-claude-plugin-sessions';
import { createDaemonSecretGuard } from '../../../../../core-daemon/src/agent-secret-guard';
import {
  createDaemonTurnCapabilities,
  type DaemonTurnCapabilities,
} from '../../../../../core-daemon/src/agent-turn-capabilities';
import { createDaemonTurnMcpLeases } from '../../../../../core-daemon/src/agent-turn-mcp-leases';
import { createDaemonChatPluginBundle } from '../../../../../core-daemon/src/chat-plugins';
import { createDaemonChatTurnFacts } from '../../../../../core-daemon/src/chat-turn-facts';
import type * as MainHostedModule from '../../../../../core-daemon/src/chat-turn-main-hosted';
import { claudePluginId } from '../../../../../core-daemon/src/chat-turn-session-reuse';
import {
  createDaemonScheduleTurnReader,
  createDaemonTurnStartedByReader,
  createDaemonTurnStarterReader,
} from '../../../../../core-daemon/src/chat-turn-starter';
import { createClaudeSetupCheck } from '../../../../../core-daemon/src/claude-setup-check';
import { createCodexTurnBuilder } from '../../../../../core-daemon/src/codex-compat-build';
import { createDaemonProjectTurnTools } from '../../../../../core-daemon/src/project-turn-tools';
import * as senders from '../../agent-messaging/sender-context';
import * as workers from '../../agent-runs/turn-runs';
import * as owners from '../../agents/work-owner';
import * as signedOut from '../../agents/no-billing-source-refusal';
import * as approvalSources from '../../approvals/approval-rule-sources';
import { sendAutomationInCoreDaemon } from '../../automations/automation-chat-send';
import { sendSplitThroughDaemon } from '../../canopy-tools/split-agent-daemon-send';
import type { AppSender } from '../../lib/app-sender-gaps';
import * as approvals from '../../lib/approval-mode-resolution';
import * as authority from '../../lib/chat-turn-approval-authority';
import * as policy from '../../lib/model-policy-state';
import * as paths from '../../lib/paths';
import * as worktrees from '../../lib/resolve-worktree';
import * as billing from '../../lib/send-billing-refusal';
import { buildTrustedAutoResume } from '../../lib/trusted-auto-resume';
import * as sessions from '../../lib/turn-session-reuse';
import * as registry from '../../lib/usage-limited-chats-registry';
import * as environmentStore from '../../lib/user-environment-store';
import {
  registerWorkspaceTypes,
  resetWorkspaceRegistry,
} from '../../lib/workspace-registry';
import * as plugins from '../../plugins/global-plugin-overlay';
import { serveAgentSends } from '../../services/agent-chat-daemon-send';
import {
  resetAgentChatHostedSendsForTests,
  sendAgentChatOnDaemonRows,
} from '../../services/agent-chat-hosted-send';
import * as facts from '../../services/chat-authorization-facts';
import { watcherSendOf } from '../../services/chat-needs-main';
import * as chats from '../../services/chat-service';
import * as gate from '../../services/chat-state-construction-gate';
import * as reads from '../../services/session-chat-scope-reads';
import { resetUnconfirmedAgentSendsForTests } from '../../services/unconfirmed-agent-sends';
import * as automationRuns from '../daemon-automation-run-send';
import * as titles from '../daemon-chat-initial-title';
import {
  createMainHostedPeer,
  desktopPeer,
} from '../daemon-chat-main-hosted-peer';
import * as chatSession from '../daemon-chat-session';
import { daemonChatSnapshot } from '../daemon-chat-view';
import { runAsVerifiedAgentSend } from '../daemon-host-send-trust';
import * as capabilities from '../daemon-turn-capabilities';
import * as desktopRuntime from '../desktop-runtime-access';
import * as daemonOwner from '../electron-daemon-owner';
import { withRetrySend } from '../main-hosted-retries';
import { asOwnRetry, asOwnUsageResume } from '../own-usage-resume';
import {
  boundTurn,
  HOST_SEND_CHAT,
  withHostSendHarness,
  type Harness,
  type HarnessCowork,
} from './daemon-host-send-payer-suite';

const mockOffersServed: boolean[] = [];

jest.mock('../../../../../core-daemon/src/chat-turn-main-hosted', () => {
  const actual = jest.requireActual<typeof MainHostedModule>(
    '../../../../../core-daemon/src/chat-turn-main-hosted',
  );
  const asInTheRealDaemon: typeof actual.createDaemonChatMainHosted = (
    options,
  ) => {
    const mainHosted = actual.createDaemonChatMainHosted({
      ...options,
      offersServed: false,
    });
    mockOffersServed.push(mainHosted.offersServed);
    return mainHosted;
  };
  return Object.defineProperties(
    {},
    {
      ...Object.getOwnPropertyDescriptors(actual),
      createDaemonChatMainHosted: {
        enumerable: true,
        configurable: true,
        value: asInTheRealDaemon,
      },
    },
  );
});

const { projectId, worktreeId, chatId } = HOST_SEND_CHAT;
const SCOPE = { projectId, worktreeId };
const MESSAGE = 'm-automatic';
const PAUSED = 'm-paused';
const TEXT = 'Write the report';
const ACCOUNT = 'me@example.com';
const NOW = Date.parse('2026-12-11T15:00:00.000Z');
const PERSONAL = { kind: 'personal' } as const;
const MODELS = { claude: 'claude-sonnet-4-6', codex: 'gpt-5.5' } as const;
const NO_BOT = { botModeOrigins: [] };
const SENDER = {
  kind: 'project',
  projectType: 'code',
  projectId: 'sender-project',
  taskId: 'sender-task',
  chatId: 'sender-chat',
} as const;

type Agent = keyof typeof MODELS;
interface Chat {
  readonly kind: 'Cowork' | 'code project';
  readonly agent: Agent;
}
type Source = WorkerAgentTurnCapabilities['plugins'][number];

interface Running {
  readonly host: Harness;
  readonly base: ChatSendMessageRequest;
  readonly turns: DaemonTurnCapabilities;
  readonly home: string;
}

type Launch =
  | {
      readonly send: (running: Running) => Promise<unknown>;
      readonly saved?: object;
      readonly onlyCowork?: string;
    }
  | { readonly leftOut: string };

const resumesAfter =
  (reason: Parameters<typeof buildTrustedAutoResume>[1]): RowSend =>
  async ({ host, base }) => {
    const paused = buildUserMessage(
      { ...base, userMessageId: PAUSED, initiationSource: 'user' },
      NOW - 2,
    );
    await host.save([paused]);
    const { text, autoResume } = buildTrustedAutoResume(
      { messages: [paused], providerType: base.providerType },
      reason,
      NOW,
      PAUSED,
    );
    await chats.dispatchLocalWorktreeChatMessage(
      asOwnUsageResume(
        {
          ...base,
          text,
          autoResume,
          resumesInterruptedTurn: true,
          initiationSource: 'automation',
        },
        ACCOUNT,
      ),
      undefined,
      false,
      undefined,
      'usage-resume',
    );
  };
type RowSend = (running: Running) => Promise<unknown>;

const resumed = (reason: string): object => ({
  userMessageSource: 'auto_resume',
  autoResume: { reason, resumesUserMessageId: PAUSED },
});

const sendSchedule: RowSend = async ({ base }) => {
  const sent = await sendAutomationInCoreDaemon(
    {
      ...base,
      ...NO_BOT,
      initiationSource: 'automation',
      nativeAutomationRunInputId: MESSAGE,
      nativeAutomationScheduleId: 'schedule-1',
      automationName: 'Morning report',
      preserveActiveTab: true,
      inputMode: 'typed',
      planMode: false,
    },
    { executionContext: 'personal' },
    {
      pluginsInUse: undefined,
      changesChatSettings: false,
      authorStarterRecorded: true,
    },
  );
  if (!sent) throw new Error('core-daemon did not take the schedule.');
};

const sendAgentMessage: RowSend = async () => {
  const { outcome, reason } = await sendAgentChatOnDaemonRows({
    schemaVersion: 1,
    commandId: 'agent-send-1',
    ...SCOPE,
    command: {
      type: 'chat.send_message',
      chatId,
      userMessageId: MESSAGE,
      text: TEXT,
      hiddenContext: { kind: 'agent-sender-context', text: 'Sent by a chat.' },
      agentSent: {
        chatTitle: 'Planner',
        projectLabel: 'Reports',
        sender: SENDER,
      },
      agentSenderProvenance: {
        version: 1,
        capturedAt: '2026-12-11T14:59:00.000Z',
        acceptedInputId: MESSAGE,
        owner: PERSONAL,
        sender: SENDER,
        ...NO_BOT,
      },
    },
  });
  if (outcome !== 'applied') throw new Error(reason ?? outcome);
};

const LAUNCHES: Readonly<Record<AppSender, Launch>> = {
  schedule: { send: sendSchedule, saved: NO_BOT },
  agent_message: {
    send: sendAgentMessage,
    saved: { agentSent: { sender: SENDER } },
  },
  watcher: {
    onlyCowork:
      'a queued message in a code project needs that chat to have its turn tools, which only the Cowork rows compose',
    saved: { watcherFired: { kind: 'ci' } },
    send: async ({ base }) => {
      const { send, needsMain } = await watcherSendOf({
        ...base,
        ...NO_BOT,
        initiationSource: 'user',
        watcherFired: { kind: 'ci' },
        hiddenContext: { kind: 'canopy-watcher-event', text: 'CI passed.' },
      });
      if (needsMain) throw new Error('core-daemon did not take the wake-up.');
      const target = { ...HOST_SEND_CHAT, userMessageId: MESSAGE };
      await createMainHostedPeer(
        target,
        desktopPeer,
        new AbortController().signal,
      ).queueHostSend(target, send, { feature: 'watcher-delivery', needsMain });
    },
  },
  usage_resume: {
    send: resumesAfter('usage_limit'),
    saved: resumed('usage_limit'),
  },
  restart_resume: {
    send: resumesAfter('app_shutdown'),
    saved: resumed('app_shutdown'),
  },
  sign_in_resume: {
    send: resumesAfter('provider_sign_in'),
    saved: resumed('provider_sign_in'),
  },
  tool_sign_in_resume: {
    send: resumesAfter('auth_recovery'),
    saved: resumed('auth_recovery'),
  },
  automatic_retry: {
    send: async ({ base }) => {
      const request = asOwnRetry(
        { ...base, ...NO_BOT, initiationSource: 'automation' },
        ACCOUNT,
      );
      await withRetrySend(
        request,
        () => true,
        () =>
          chats.dispatchLocalWorktreeChatMessage(
            request,
            undefined,
            false,
            true,
          ),
      );
    },
  },
  split_chat: {
    send: async ({ host, base: { userMessageId: _own, ...request } }) => {
      void _own;
      await sendSplitThroughDaemon(
        { ...request, ...NO_BOT },
        { signal: undefined, onTurnAccepted: () => undefined },
        async ({ commandId, command }) => {
          if (command.type !== 'chat.patch_tab_settings')
            throw new Error(`Unexpected command ${command.type}`);
          await host.patchTab({ ...command.patch });
          return { commandId, revision: 1, outcome: 'applied' };
        },
      );
    },
  },
  pinned_resume: {
    leftOut:
      'needs an account proxy, which daemon-host-send-payer-suite stands in for',
  },
  stop_resume: { leftOut: 'listed gap: resumes_only_main_turns' },
  merge_or_ci_chat: {
    leftOut:
      'starts its own chat from a pull request, in hook-send-connection-suite',
  },
  new_chat: {
    leftOut: 'starts its own chat from a hook, in hook-send-connection-suite',
  },
};

const LOADS_PICKED_PLUGINS: readonly {
  readonly sender: AppSender;
  readonly send: RowSend;
}[] = [
  { sender: 'schedule', send: sendSchedule },
  { sender: 'agent_message', send: sendAgentMessage },
];

const WITHOUT_A_PERSON: readonly AppSender[] = [
  'schedule',
  'agent_message',
  'watcher',
];
const COWORK_CLAUDE: Chat = { kind: 'Cowork', agent: 'claude' };
const OTHER_CHATS: readonly Chat[] = [
  { kind: 'Cowork', agent: 'codex' },
  { kind: 'code project', agent: 'claude' },
  { kind: 'code project', agent: 'codex' },
];

const launchesIn = (
  chat: Chat,
  among: readonly string[],
): (Chat & {
  readonly sender: string;
  readonly launch: Exclude<Launch, { leftOut: string }>;
})[] =>
  Object.entries(LAUNCHES).flatMap(([sender, launch]) =>
    'leftOut' in launch ||
    !among.includes(sender) ||
    (launch.onlyCowork !== undefined && chat.kind !== 'Cowork')
      ? []
      : [{ ...chat, sender, launch }],
  );

const LARGE_INDEX = `# Harbor\n${'- One more made-up page of the harbor guide.\n'.repeat(1_900)}`;
const PLUGINS: readonly {
  readonly what: string;
  readonly name: string;
  readonly files: Readonly<Record<string, string>>;
}[] = [
  {
    what: 'an index over 64 KiB',
    name: 'harbor',
    files: {
      'index.md': LARGE_INDEX,
      'skills/tides/SKILL.md': '---\nname: tides\n---\nRead the tide table.\n',
    },
  },
  {
    what: 'the headers team plugins use',
    name: 'atlas',
    files: {
      'index.md': '# Atlas\n',
      '.in_use/4242': '',
      'skills/maps/SKILL.md':
        '---\nname: maps\nreference: ./legend.txt\nrfc: 7946\n---\nDraw a map.\n',
      'skills/maps/rules/scale.md':
        '---\ntitle: Scale\nimpact: HIGH\nimpactDescription: readable\ntags: a, b\n---\nState the scale.\n',
      'agents/surveyor.md':
        '---\nname: surveyor\npermissionMode: bypassPermissions\nskills: maps\n---\nMeasure twice.\n',
    },
  },
];

async function putAll(
  folder: string,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    const file = join(folder, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
}

function connectApp(
  host: Harness,
  { kind }: Chat,
  answer: () => WorkerAgentTurnCapabilities,
): void {
  const instruction = (name: string, params: unknown): Promise<unknown> =>
    host.call(name, params, true);
  const session = {
    runtime: { agentCustody: 'desktop' },
    manifest: {
      has: (): boolean => true,
      schemaRevisions: host.schemaRevisions,
    },
    query: host.asDesktop,
    instruction,
  };
  jest.spyOn(paths, 'getDataDir').mockReturnValue(host.dataRoot);
  jest
    .spyOn(paths, 'getUnconfirmedAgentSendsFilePath')
    .mockReturnValue(join(host.dataRoot, 'unconfirmed-agent-sends.json'));
  jest.spyOn(gate, 'isChatStateConstructionAdmitted').mockReturnValue(false);
  jest
    .spyOn(chatSession, 'openDaemonChatSession')
    .mockResolvedValue(session as never);
  jest
    .spyOn(desktopRuntime, 'getDesktopCanopyRuntime')
    .mockReturnValue({ instruction } as never);
  serveAgentSends(() => Promise.resolve(session as never));
  jest.spyOn(reads, 'readSessionChatScope').mockImplementation(async () => {
    const snapshot = await host.asDesktop('core.chat.snapshot.get', {
      scope: { workspaceId: projectId, worktreeId },
    });
    return { tabsFile: daemonChatSnapshot(snapshot as never).tabsFile };
  });
  jest
    .spyOn(capabilities, 'capabilitiesForDaemonTurn')
    .mockImplementation(() => Promise.resolve(answer()));
  jest.spyOn(environmentStore, 'readEnvironmentConfig').mockResolvedValue({
    data: createDefaultEnvironmentConfig('2026-01-01T00:00:00Z'),
    encryptionAvailable: true,
  });
  jest
    .spyOn(plugins, 'resolveEffectiveChatPluginSelections')
    .mockResolvedValue({ collectionIds: [], skillRefs: [], pluginRefs: [] });
  jest
    .spyOn(signedOut, 'isNoBillingSourceRefusalCached')
    .mockReturnValue(false);
  jest.spyOn(daemonOwner, 'unservedTurnBilling').mockResolvedValue(undefined);
  jest.spyOn(billing, 'resolveSendBillingRefusal').mockResolvedValue(null);
  jest
    .spyOn(approvalSources, 'resolvePersistedApprovalMode')
    .mockResolvedValue('ask');
  jest
    .spyOn(approvals, 'resolvePersistedApprovalMode')
    .mockResolvedValue('ask');
  jest
    .spyOn(authority, 'resolveCommittedChatApprovalMode')
    .mockResolvedValue('ask');
  jest.spyOn(sessions, 'sendStopsBackgroundWork').mockResolvedValue(false);
  jest.spyOn(policy, 'isModelBlockedByStoredPolicy').mockResolvedValue(false);
  jest.spyOn(owners, 'prepareSessionWorkOwner').mockReturnValue({
    owner: Promise.resolve(PERSONAL),
    commit: () => true,
  });
  jest
    .spyOn(chats, 'assertWorktreeChatSendNotSplitLocked')
    .mockReturnValue(SCOPE);
  jest.spyOn(registry, 'clearUsageLimitedChat').mockResolvedValue(undefined);
  jest
    .spyOn(senders, 'withAgentSenderAuthority')
    .mockImplementation((message, send) =>
      runAsVerifiedAgentSend(message, send),
    );
  jest.spyOn(senders, 'revalidateAgentSenderRequest').mockResolvedValue();
  jest
    .spyOn(facts, 'readChatAuthorizationFacts')
    .mockResolvedValue({ executionContext: 'personal' });
  jest.spyOn(workers, 'findWorkerRoot').mockResolvedValue({
    id: kind === 'Cowork' ? COWORK_WORKSPACE_FILE_ROOT_ID : 'root-a',
  } as never);
  jest.spyOn(worktrees, 'resolveWorktreeCwd').mockReturnValue(host.worktree);
  jest.spyOn(titles, 'scheduleDaemonChatTitle').mockReturnValue(undefined);
  chats.setDaemonHostChatSend((request) => host.usageResume(request, false));
  automationRuns.setDaemonAutomationRunSend((sent) =>
    host.automation(sent.request, {
      checksChat: true,
      savedApprovalMode: 'ask',
      executionContext: sent.run.executionContext,
      beforeCommit: sent.beforeCommit,
      watch: sent.watch,
    }),
  );
}

async function withChat(
  chat: Chat,
  run: (running: Running) => Promise<void>,
  picked: readonly Omit<Source, 'path'>[] = [],
): Promise<void> {
  const setupErrors: unknown[] = [];
  let folder: string | null = null;
  let home = '';
  let sources: readonly Source[] = [];
  let turns: DaemonTurnCapabilities | undefined;
  const answer = (): WorkerAgentTurnCapabilities => ({
    skills: [],
    plugins: [...sources],
    unprepared: [],
  });
  const resolveCwd = (): Promise<string | null> => Promise.resolve(folder);
  const cowork = ({
    dataRoot,
    getRepository,
  }: Parameters<
    NonNullable<
      NonNullable<Parameters<typeof withHostSendHarness>[1]>['cowork']
    >
  >[0]): HarnessCowork => {
    home = join(dataRoot, 'home');
    const turnStarter = createDaemonTurnStarterReader(getRepository);
    const real = createDaemonTurnCapabilities({
      dataRoot,
      repository: getRepository,
      store: () =>
        createDaemonChatPluginBundle({
          canonicalDataRoot: dataRoot,
          os: 'linux',
        }).store,
      ask: () => Promise.resolve(answer()),
      buildCodex: createCodexTurnBuilder(undefined),
      mcp: {
        leases: createDaemonTurnMcpLeases({ release: () => undefined }),
        resolveCwd,
        turnStarter,
        turnStartedBy: createDaemonTurnStartedByReader(getRepository),
        runsSchedule: createDaemonScheduleTurnReader(getRepository),
      },
    });
    turns = real;
    const tools = createDaemonProjectTurnTools({
      owner: () => undefined,
      getRepository,
      turnStarter,
      toolsNamespace: 'canopy',
    });
    const { noSecrets, ambient } = createDaemonChatTurnFacts({
      dataRoot,
      environment: () => ({}),
      getRepository,
      preferences: () => Promise.resolve({ aiCreditsRoutingMode: 'off' }),
      providerAuth: () => undefined,
      secretGuard: createDaemonSecretGuard(dataRoot),
      codexSecrets: () => true,
      codexAmbient: () => true,
      primeProjectEnvironment: () => Promise.resolve(),
    });
    return {
      wholeTurnLimit: tools.wholeTurnLimit,
      facts: { noSecrets, ambient },
      toolsOnPorts: {
        claudeSetupNeedsMain: createClaudeSetupCheck({
          resolveCwd,
          environment: { HOME: home },
          readPreferences: () => Promise.resolve(DEFAULT_PREFERENCES),
          capabilities: real,
          appChecksOwnPlugins: () => true,
          onError: (error) => setupErrors.push(error),
        }),
        canLimitWholeTurn: tools.canLimitWholeTurn,
        capabilities: () => Promise.resolve(answer()),
      },
    };
  };
  if (chat.kind === 'Cowork')
    registerWorkspaceTypes(new Map([[projectId, 'cowork']]));
  mockOffersServed.length = 0;
  await withHostSendHarness(
    async (host) => {
      expect({ offersServed: mockOffersServed }).toEqual({
        offersServed: [false],
      });
      folder = host.worktree;
      sources = picked.map((plugin) => ({
        ...plugin,
        path: join(host.dataRoot, 'marketplace', plugin.pluginName),
      }));
      connectApp(host, chat, answer);
      const settings = {
        providerType: chat.agent,
        executionHarness: chat.agent,
        model: MODELS[chat.agent],
        approvalMode: 'ask',
        deferredToolsAllowed: true,
      } as const;
      await host.patchTab({
        ...settings,
        executionContext: 'personal',
        ...(picked.length > 0 && {
          pluginSelections: {
            collectionIds: [],
            skillRefs: [],
            pluginRefs: picked.map(({ marketplaceId, pluginName }) => ({
              marketplaceId,
              pluginName,
            })),
          },
        }),
      });
      await run({
        host,
        home,
        base: {
          ...HOST_SEND_CHAT,
          userMessageId: MESSAGE,
          text: TEXT,
          ...settings,
        },
        get turns() {
          if (!turns) throw new Error('Only a Cowork chat has its turn tools.');
          return turns;
        },
      });
      expect(setupErrors).toEqual([]);
    },
    {
      mainHosted: true,
      providerType: chat.agent,
      pausedOn: ACCOUNT,
      ...(chat.kind === 'Cowork' && { cowork }),
    },
  );
}

async function automaticMessages({
  repository,
}: Harness): Promise<PersistedChatMessage[]> {
  const { tabsFile } = await repository.getState(SCOPE, { chatIds: [chatId] });
  return (tabsFile.tabs.find(({ id }) => id === chatId)?.messages ?? []).filter(
    ({ id, role }) => role === 'user' && id !== PAUSED,
  );
}

async function launched(
  { host, base }: Running,
  saved: object = {},
): Promise<Awaited<ReturnType<typeof boundTurn>>> {
  const id = (await automaticMessages(host))[0]?.id ?? MESSAGE;
  const run = await boundTurn(host.binds, id);
  expect(run.providerId).toBe(base.providerType);
  host.finish(id);
  await host.settled();
  expect(await automaticMessages(host)).toMatchObject([{ id, ...saved }]);
  expect(host.binds.map(([{ turnId }]) => turnId)).toEqual([id]);
  await expect(host.starter(id)).resolves.toBe('ordinary');
  return run;
}

describe('CAN-9913: a message no person sent starts in core-daemon', () => {
  beforeAll(async () => {
    await import('../../../../../core-daemon/src/agent-claude-turn-harness');
    await withHostSendHarness(() => Promise.resolve());
  }, 180_000);

  afterEach(() => {
    jest.restoreAllMocks();
    chats.setDaemonHostChatSend(undefined);
    automationRuns.setDaemonAutomationRunSend(undefined);
    serveAgentSends(undefined);
    resetAgentChatHostedSendsForTests();
    resetUnconfirmedAgentSendsForTests();
    resetWorkspaceRegistry();
  });

  it.each(
    OTHER_CHATS.filter(({ kind }) => kind === 'code project').flatMap((chat) =>
      launchesIn(chat, ['sign_in_resume', 'tool_sign_in_resume']),
    ),
  )(
    '$sender in a $kind chat on $agent runs in the Plan mode the chat has',
    async ({ launch, ...chat }) => {
      await withChat(chat, async (running) => {
        const { host, home, base } = running;
        await host.patchTab({ planMode: true });
        await launch.send({
          host,
          home,
          base: { ...base, planMode: true },
          get turns() {
            return running.turns;
          },
        });
        const run = await launched(running, launch.saved);
        expect(run.launch?.mode.planMode).toBe(true);
      });
    },
    60_000,
  );

  it.each([
    ...launchesIn(COWORK_CLAUDE, Object.keys(LAUNCHES)),
    ...OTHER_CHATS.flatMap((chat) => launchesIn(chat, WITHOUT_A_PERSON)),
  ])(
    '$sender in a $kind chat on $agent',
    async ({ launch, ...chat }) => {
      await withChat(chat, async (running) => {
        await launch.send(running);
        await launched(running, launch.saved);
      });
    },
    60_000,
  );

  it.each(
    LOADS_PICKED_PLUGINS.flatMap((row) =>
      PLUGINS.map((plugin) => ({ ...row, ...plugin })),
    ),
  )(
    '$sender in a Cowork chat on claude loads the picked plugin with $what',
    async ({ send, name, files }) => {
      await withChat(
        COWORK_CLAUDE,
        async (running) => {
          const { host, turns } = running;
          await putAll(join(host.dataRoot, 'marketplace', name), {
            '.claude-plugin/plugin.json': JSON.stringify({ name }),
            ...files,
          });
          await send(running);
          const run = await launched(running);
          await turns.prepare(run, new AbortController().signal);
          const loaded = await daemonClaudePlanIsolation(
            turns.claude(run.turnRunId) ?? [],
            turns,
          );
          if (typeof loaded === 'string') throw new Error(loaded);
          expect(loaded.plugins.plugins).toMatchObject([
            { id: claudePluginId('team', name) },
          ]);
          await expect(
            readFile(
              join(loaded.plugins.plugins[0]?.path ?? '', 'index.md'),
              'utf8',
            ),
          ).resolves.toBe(files['index.md']);
        },
        [
          {
            marketplaceId: 'team',
            pluginName: name,
            provider: 'claude',
            mode: 'native',
            category: '',
          },
        ],
      );
    },
    60_000,
  );

  it.each(PLUGINS)(
    'schedule in a Cowork chat on claude leaves out nothing of a plugin the project turns on, with $what',
    async ({ files }) => {
      await withChat(COWORK_CLAUDE, async (running) => {
        const { host, home } = running;
        await installClaudePlugin(home, { files });
        await putAll(home, { '.claude/settings.json': '{}' });
        await putAll(host.worktree, {
          '.claude/settings.json': JSON.stringify({
            enabledPlugins: { [OWN_PLUGIN]: true },
          }),
        });
        await sendSchedule(running);
        await launched(running);
        const options = { cwd: host.worktree, env: { HOME: home } };
        const rules = { admissions: [], modsDisabled: false };
        expect(
          claudePartsLeftOut(
            options,
            rules,
            claudeHomeMcp(host.worktree, options.env, rules),
            {},
          ),
        ).toEqual({ plugins: [], variables: [] });
        const turnedOff = (ownPlugins?: typeof rules): unknown =>
          Reflect.get(
            Object(
              withClaudeProjectSettings(
                { ...options, settings: {} },
                {
                  localMemoryEnabled: false,
                  leased: false,
                  ...(ownPlugins && { ownPlugins }),
                },
              ).settings,
            ),
            'enabledPlugins',
          );
        expect(turnedOff()).toEqual({ [OWN_PLUGIN]: false });
        expect(turnedOff(rules)).toEqual({});
      });
    },
    60_000,
  );
});
