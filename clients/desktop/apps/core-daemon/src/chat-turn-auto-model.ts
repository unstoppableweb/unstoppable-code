import { randomUUID } from 'node:crypto';
import type { DaemonCloudAccountServices } from '@canopy/core-runtime/node/cloud-account/daemon';
import { readCloudAccountAccess } from '@canopy/core-runtime/node/cloud-account/access';
import {
  reduceChatSetModelTab,
  type ChatSetModelPolicyContext,
} from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  buildTabMetadataPatch,
  isSamePersistedValue,
} from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
import {
  autoRouteHarness,
  isAutoModelRoutingInProgressError,
  MODEL_ROUTING_PATH,
  MODEL_ROUTING_TIMEOUT_MS,
  resolveAutoModel,
  routeAutoTurn,
  type AutoRouteRequest,
  type AutoRouteWorkspace,
  type AutoTurnResolution,
  type DesktopCandidateModel,
} from '@canopy/core-runtime/node/chat/model-routing';
import {
  modelDefaultsScope,
  readModelDefaults,
} from '@canopy/core-runtime/node/preferences/domain';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type {
  CoreChatTurnLaunchIntent,
  CoreProviderAuthSnapshot,
  WorkerAgentTurnCredentialRoute,
} from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  AI_CREDITS_WORK_OWNER_HEADER,
  type WorkOwner,
} from '@canopy/protocol/llm-gateway';
import {
  canonicalModelRoutingModelId,
  type AutoModelRoutingRequestV1,
  type AutoModelRoutingResponseV1,
} from '@canopy/protocol/model-routing';
import { isCodexModelAvailableToAccount } from '@canopy/protocol/models';
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  parseWorkspaceContext,
  serializeWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  hostAttachmentsOf,
  messageHostAttachments,
} from './chat-host-attachments';
import type { DaemonProviderHarness } from './agent-provider-turn-harness';
import type { ChatTurnLaunchAttemptRecord } from './chat-host-ports';
import type { ChatTab } from './chat-turn-dispatch-match';
import { DEVICE_SECRETS_REFUSED } from './chat-turn-launch-features';
import {
  createDaemonPreferenceThinkingLevels,
  daemonModelPin,
} from './preference-model-facts';
import { DAEMON_PREFERENCE_MODEL_PINS } from './preference-model-pins.generated';

type Harness = 'claude' | 'codex';
export const AUTO_MODEL_AGENTS: readonly Harness[] = ['claude', 'codex'];
type Repository = Pick<ChatStateV2Repository, 'getState' | 'transactWith'>;

const RETRIES = 3;

export const AUTO_MODEL_REFUSALS = {
  payer:
    "Auto can't use this payment method yet. Choose a specific model, then send your message again.",
  tools:
    "The agent Auto chose can't use this chat's tools yet. Choose a specific model, then send your message again.",
  persistent: 'Choose a specific Codex model to use Persistent.',
  speed:
    'Ultra fast needs a specific model. Choose a model that offers Ultra fast, or choose Regular or Fast.',
  credits:
    "Auto can't choose a model for a chat paid with AI Credits on the background service yet. Choose a model, then send your message again.",
  unserved:
    "Auto isn't available on this chat's background service. Choose a model, then send your message again.",
  owner:
    "Couldn't tell who pays for choosing a model, so your message wasn't sent. Choose a model, then send it again.",
  none: "Auto couldn't find a model this chat can use, so your message wasn't sent. Choose a model, then send it again.",
  busy: "Auto is still choosing a model, so your message wasn't sent. Send it again in a moment.",
  notApplied:
    "The model Auto chose couldn't be applied, so your message wasn't sent. Send it again.",
  secrets: DEVICE_SECRETS_REFUSED,
} as const;

export class AutoModelRefusedError extends Error {
  constructor(readonly reason: keyof typeof AUTO_MODEL_REFUSALS) {
    super(AUTO_MODEL_REFUSALS[reason]);
    this.name = 'AutoModelRefusedError';
  }
}

export interface DaemonAutoModelOptions {
  readonly account: () =>
    | Pick<DaemonCloudAccountServices, 'authority' | 'requests'>
    | undefined;
  readonly enabled: () => boolean;
  readonly preferences: () => Promise<PreferencesData | undefined>;
  readonly providerAuth: () => CoreProviderAuthSnapshot | undefined;
  readonly codexAccountModels: (
    signal?: AbortSignal,
  ) => Promise<ReadonlySet<string> | null>;
  readonly workspace: (projectId: string) => Promise<AutoRouteWorkspace>;
  readonly workOwner: (projectId: string) => Promise<WorkOwner | undefined>;
}

export interface DaemonAutoModelRequest {
  readonly projectId: string;
  readonly tab: ChatTab;
  readonly request: AutoRouteRequest;
  readonly fast: boolean;
  readonly owner: WorkOwner | undefined;
  readonly leaveOut?: readonly Harness[];
  readonly signal?: AbortSignal;
}

export interface DaemonAutoModel {
  (request: DaemonAutoModelRequest): Promise<AutoTurnResolution>;
  readonly signedInto?: (harness: Harness) => boolean | undefined;
}

export function noAutoAgentLeft(
  tab: ChatTab,
  messageId: string,
  leaveOut: readonly Harness[],
  signedInto: (harness: Harness) => boolean | undefined,
): string | undefined {
  const continued = autoRouteHarness(
    tab,
    messageId,
    (model) => daemonModelPin(model)?.harness,
  );
  const agents = continued ? [continued] : AUTO_MODEL_AGENTS;
  if (
    agents.some(
      (agent) => !leaveOut.includes(agent) && signedInto(agent) !== false,
    )
  )
    return undefined;
  return AUTO_MODEL_REFUSALS[
    leaveOut.some((agent) => signedInto(agent) !== false) ? 'secrets' : 'none'
  ];
}

const thinkingLevelsOf = createDaemonPreferenceThinkingLevels();

const wait = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
  new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

function paysWithCredits(
  tab: ChatTab,
  { aiCreditsRoutingMode }: Pick<PreferencesData, 'aiCreditsRoutingMode'>,
): boolean {
  return (
    tab.aiCreditsRouting?.active === true ||
    (tab.subscriptionBillingOverride !== true && aiCreditsRoutingMode === 'on')
  );
}

class RoutingInProgress extends Error {
  constructor(readonly retryAfterMs: number | undefined) {
    super('Model routing is still in progress.');
  }
}

function parseResponse(
  body: unknown,
  { requestId }: AutoModelRoutingRequestV1,
): AutoModelRoutingResponseV1 {
  if (
    !isRecord(body) ||
    body.requestId !== requestId ||
    typeof body.modelId !== 'string' ||
    (body.outcome !== 'selected' && body.outcome !== 'fallback')
  )
    throw new Error('Model routing gave an answer that cannot be read.');
  const { routingCostUsd, routingCredits, fallbackReason } = body;
  return {
    schemaVersion: 1,
    requestId,
    outcome: body.outcome,
    modelId: body.modelId,
    ...(typeof routingCostUsd === 'number' && { routingCostUsd }),
    ...(typeof routingCredits === 'number' && { routingCredits }),
    ...(fallbackReason === 'policy_blocked' && { fallbackReason }),
  };
}

export function createDaemonAutoModel(
  options: DaemonAutoModelOptions,
): DaemonAutoModel {
  const signedInto = (harness: Harness): boolean | undefined => {
    const status =
      options.providerAuth()?.providers[harness].lastConfirmedStatus;
    return status && status.probeFailed !== true
      ? status.authenticated === true
      : undefined;
  };
  const choose: DaemonAutoModel = async ({
    projectId,
    tab,
    request,
    fast,
    owner,
    leaveOut = [],
    signal,
  }) => {
    const account = options.account();
    const preferences = await options.preferences();
    if (!account || !preferences) throw new AutoModelRefusedError('unserved');
    if (paysWithCredits(tab, preferences))
      throw new AutoModelRefusedError('credits');
    const access = await readCloudAccountAccess(account.authority);
    if (access.kind !== 'ok') throw new AutoModelRefusedError('unserved');
    const workOwner = owner ?? (await options.workOwner(projectId));
    if (!workOwner) throw new AutoModelRefusedError('owner');
    if (access.hasCredential && access.executionUnknownReason(workOwner))
      throw new AutoModelRefusedError('unserved');
    const signedIn = (harness: Harness): boolean =>
      signedInto(harness) === true;
    const workspace = await options.workspace(projectId);
    const { byProvider: defaults } = readModelDefaults(
      preferences,
      modelDefaultsScope({ coworkProject: workspace === 'cowork' }),
    );
    const post = async (
      body: AutoModelRoutingRequestV1,
    ): Promise<AutoModelRoutingResponseV1> => {
      const answer = await account.requests.request({
        audience: { operation: 'model.routing.resolve', key: body.requestId },
        method: 'POST',
        path: MODEL_ROUTING_PATH,
        body,
        headers: {
          [AI_CREDITS_WORK_OWNER_HEADER]: serializeWorkspaceContext(workOwner),
        },
        expectedCredentialGeneration: access.credentialGeneration,
        timeoutMs: MODEL_ROUTING_TIMEOUT_MS,
        ...(signal && { signal }),
      });
      if (answer.kind === 'response' && answer.status === 200)
        return parseResponse(answer.body, body);
      const refusal = isRecord(answer.body) ? answer.body.error : undefined;
      if (isRecord(refusal) && refusal.code === 'model_routing_in_progress')
        throw new RoutingInProgress(answer.retryAfterMs);
      throw new Error('Model routing refused the request.');
    };
    const route = (): Promise<AutoTurnResolution | null> =>
      routeAutoTurn(
        {
          request,
          tab,
          lane: 'provider_subscription',
          fast,
          defaults: {
            claude: defaults.claude.model,
            codex: defaults.codex.model,
          },
          workspace,
          workOwner,
          ...(signal && { signal }),
        },
        {
          wireModel: (model) => daemonModelPin(model)?.gatewayId,
          harnessOfModel: (model) => daemonModelPin(model)?.harness,
          signedIn: (harness) =>
            Promise.resolve(!leaveOut.includes(harness) && signedIn(harness)),
          models: async ({ thinkingLevel, signedIn: agents }) => {
            const accountModels = agents.has('codex')
              ? await options.codexAccountModels(signal)
              : null;
            return DAEMON_PREFERENCE_MODEL_PINS.models.map(
              (pin): DesktopCandidateModel => ({
                id: pin.id,
                wireModelId: pin.gatewayId ?? pin.id,
                label: pin.label,
                ...(pin.description !== undefined && {
                  description: pin.description,
                }),
                harness: pin.harness,
                native:
                  pin.harness !== 'codex' ||
                  isCodexModelAvailableToAccount(pin.id, accountModels),
                gateway: pin.gatewayRoutable,
                supportsThinking: thinkingLevelsOf(pin.id).includes(
                  thinkingLevel,
                ),
                blocked:
                  access.hasCredential &&
                  access.modelPolicy({
                    owner: workOwner,
                    scope: 'owner',
                    governedModelId: canonicalModelRoutingModelId(
                      pin.gatewayId ?? pin.id,
                    ),
                    mode: 'admission',
                  }).kind !== 'allowed',
              }),
            );
          },
          resolve: (body) =>
            resolveAutoModel(
              body,
              {
                enabled: options.enabled,
                onDisabled: () => () => undefined,
                credentials: async () => {
                  const read = await account.authority.read();
                  if (read.kind !== 'ok' || !access.hasCredential)
                    throw new Error('Nobody is signed in.');
                  const capabilities = read.record?.entry.capabilities;
                  return {
                    capabilities: Array.isArray(capabilities)
                      ? capabilities.map(String)
                      : [],
                  };
                },
                post,
                inProgress: (error) =>
                  error instanceof RoutingInProgress
                    ? {
                        ...(error.retryAfterMs !== undefined && {
                          retryAfterMs: error.retryAfterMs,
                        }),
                      }
                    : undefined,
              },
              signal,
            ),
        },
      );
    for (let attempt = 1; ; attempt += 1)
      try {
        const resolution = await route();
        if (!resolution)
          throw new AutoModelRefusedError(
            leaveOut.some(signedIn) ? 'secrets' : 'none',
          );
        return resolution;
      } catch (error) {
        if (!isAutoModelRoutingInProgressError(error)) throw error;
        if (attempt >= RETRIES) throw new AutoModelRefusedError('busy');
        await wait(error.retryAfterMs, signal);
        signal?.throwIfAborted();
      }
  };
  return Object.assign(choose, { signedInto });
}

const EXCLUDED: ReadonlySet<string> = new Set([
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
]);

interface AutoTurnKey {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly messageId: string;
  readonly queueEntryId: string | undefined;
}

interface AutoTurnSource {
  readonly tab: ChatTab;
  readonly text: string;
  readonly files: ReturnType<typeof messageHostAttachments>;
}

async function autoTurnSource(
  repository: Repository,
  key: AutoTurnKey,
): Promise<AutoTurnSource | undefined> {
  const state = await repository.getState(key.scope, {
    chatIds: [key.chatId],
    messageAnchor: { messageId: key.messageId },
  });
  const tab = state.tabsFile.tabs.find(({ id }) => id === key.chatId);
  if (!tab || tab.kind === 'file') return undefined;
  const queued = state.runtimeByChatId[key.chatId]?.queuedMessages?.find(
    ({ id, request }) =>
      id === key.queueEntryId && request.userMessageId === key.messageId,
  )?.request;
  if (queued)
    return { tab, text: queued.text, files: hostAttachmentsOf(queued) };
  const message = tab.messages.find(({ id }) => id === key.messageId);
  if (message?.role !== 'user') return undefined;
  return {
    tab,
    text: message.blocks
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n\n'),
    files: messageHostAttachments(message),
  };
}

function withModel(
  intent: CoreChatTurnLaunchIntent,
  model: string,
): CoreChatTurnLaunchIntent {
  const harness = daemonModelPin(model)?.harness;
  if (!harness) throw new AutoModelRefusedError('notApplied');
  const { defaultRoute, ...named } = intent;
  void defaultRoute;
  return {
    ...named,
    model: { ...intent.model, selectedModelId: model },
    harness: { providerType: harness, executionHarness: harness },
  };
}

const NATIVE_POLICY: Omit<
  ChatSetModelPolicyContext,
  'currentHarness' | 'targetHarness' | 'resolveSavedTargetHarness'
> = {
  getProviderForModel: (model) => daemonModelPin(model)?.harness,
  hasContinuationSession: (tab) => Boolean(tab.sdkSessionId),
  supportsHarnessChoice: true,
  isNativeOpenCodeCurrent: false,
  isNativeOpenCodeNext: false,
};

function fallbackNotice(
  modelId: string,
  durableLoss: boolean,
  timestamp: number,
): ChatTab['messages'][number] {
  const label = daemonModelPin(modelId)?.label ?? modelId;
  return {
    id: `auto-model-${randomUUID()}`,
    role: 'system',
    timestamp,
    blocks: [
      {
        type: 'text',
        text: durableLoss
          ? `Model routing is unavailable for this account, so this chat is now using ${label}.`
          : `Model routing couldn’t choose a model, so this message used ${label}.`,
      },
    ],
  };
}

function onChatModel(
  intent: CoreChatTurnLaunchIntent,
  model: string,
): CoreChatTurnLaunchIntent {
  const sent = intent.model.selectedModelId;
  const agent = daemonModelPin(model)?.harness;
  return sent && agent && daemonModelPin(sent)?.harness !== agent
    ? withModel(intent, model)
    : { ...intent, model: { ...intent.model, selectedModelId: model } };
}

export function onOwnModel(
  tab: ChatTab,
  intent: CoreChatTurnLaunchIntent,
): CoreChatTurnLaunchIntent | undefined {
  if (tab.model === undefined) return undefined;
  if (tab.modelSelectionMode === 'auto') return onChatModel(intent, tab.model);
  const { harness, defaultRoute, ...named } = intent;
  void harness;
  void defaultRoute;
  return { ...named, model: { ...intent.model, selectedModelId: tab.model } };
}

async function keepsChatModel(
  repository: Repository,
  input: AutoTurnInput,
): Promise<CoreChatTurnLaunchIntent | undefined> {
  const { scope, chatId, messageId, intent, attemptRef, now } = input;
  const model = (await autoTurnSource(repository, input))?.tab.model;
  if (!model) return undefined;
  const chosen = onChatModel(intent, model);
  const unbilled = typeof input.spoken?.payer === 'object';
  const checkedRevision = unbilled
    ? undefined
    : await input.spoken?.requireTools(chosen);
  const kept = { model: false };
  await repository.transactWith(
    scope,
    (current, revision, transaction) => {
      kept.model = false;
      const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
      const record = transaction.turnLaunchAttempts?.forMessage(
        chatId,
        messageId,
      );
      if (
        !tab ||
        tab.model !== model ||
        tab.kind === 'file' ||
        record?.attemptRef !== attemptRef ||
        record.state !== 'admitted' ||
        record.stopRequestId !== undefined
      )
        return [];
      if (checkedRevision !== undefined && checkedRevision !== revision)
        throw new AutoModelRefusedError('tools');
      kept.model = true;
      if (
        tab.modelSelectionMode !== 'auto' ||
        tab.autoRoutedModels?.[messageId] === model
      )
        return [];
      return [
        {
          type: 'tab.metadata_patched',
          tabId: chatId,
          patch: {
            autoRoutedModels: { ...tab.autoRoutedModels, [messageId]: model },
          },
        },
        {
          type: 'message.upserted',
          chatId,
          message: fallbackNotice(model, false, (now ?? Date.now)()),
        },
      ];
    },
    { source: 'renderer-command', chatIds: [chatId] },
  );
  return kept.model ? chosen : undefined;
}

export type UnbilledProvider = DaemonProviderHarness | 'ollama';
export type SpokenAutoPayer =
  | WorkerAgentTurnCredentialRoute
  | { readonly unbilledProvider: UnbilledProvider };

export interface AutoTurnInput extends AutoTurnKey {
  readonly attemptRef: string;
  readonly intent: CoreChatTurnLaunchIntent;
  readonly owner: WorkOwner | undefined;
  readonly spoken?: {
    readonly payer: SpokenAutoPayer;
    readonly requireTools: (
      chosen: CoreChatTurnLaunchIntent,
      project?: (tab: ChatTab) => ChatTab,
    ) => Promise<number | undefined>;
  };
  readonly leaveOut?: readonly Harness[];
  readonly onPicked?: (takeBack: () => Promise<void>) => void;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

export function choosesTurnModel(
  projectId: string,
  intent: CoreChatTurnLaunchIntent,
  record: Pick<ChatTurnLaunchAttemptRecord, 'choosesModel' | 'asyncQuestionId'>,
): boolean {
  return (
    (intent.modelSelectionMode === 'auto' || record.choosesModel === true) &&
    record.asyncQuestionId === undefined &&
    !isBotProjectId(projectId) &&
    !EXCLUDED.has(projectId)
  );
}

function chatOwner(
  { executionContext }: ChatTab,
  sentBy: WorkOwner | undefined,
): WorkOwner | undefined {
  if (executionContext === undefined) return sentBy;
  const owner = parseWorkspaceContext(executionContext);
  if (!owner) throw new AutoModelRefusedError('owner');
  return owner;
}

function settledModel(
  tab: ChatTab,
  { messageId, intent }: AutoTurnInput,
): CoreChatTurnLaunchIntent | undefined {
  const { model, modelSelectionMode, autoRoutedModels } = tab;
  const automatic = modelSelectionMode === 'auto';
  const chosen = autoRoutedModels?.[messageId];
  if (chosen !== undefined && (automatic || chosen === model))
    return withModel(intent, chosen);
  if (automatic) return undefined;
  const own = onOwnModel(tab, intent);
  if (!own) throw new AutoModelRefusedError('notApplied');
  return own;
}

export async function chooseTurnModel(
  repository: Repository,
  input: AutoTurnInput,
  choose: DaemonAutoModel | undefined,
): Promise<CoreChatTurnLaunchIntent> {
  try {
    if (input.spoken && input.spoken.payer !== 'native')
      throw new AutoModelRefusedError('payer');
    const chosen =
      (await chooseOnce(repository, input, choose)) ??
      (await chooseOnce(repository, input, choose));
    if (!chosen) throw new AutoModelRefusedError('notApplied');
    return chosen;
  } catch (error) {
    const { spoken, signal } = input;
    const needsLeftOutAgent =
      error instanceof AutoModelRefusedError && error.reason === 'secrets';
    if (!spoken || signal?.aborted || needsLeftOutAgent) throw error;
    const kept = await keepsChatModel(repository, input);
    if (!kept) throw error;
    return kept;
  }
}

type TabPatch = ReturnType<typeof buildTabMetadataPatch>;

async function takePickBack(
  repository: Repository,
  { scope, chatId }: AutoTurnKey,
  model: string,
  { picked, undo }: { readonly picked: TabPatch; readonly undo: TabPatch },
): Promise<void> {
  await repository.transactWith(
    scope,
    ({ tabsFile }) => {
      const tab = tabsFile.tabs.find(({ id }) => id === chatId);
      if (
        !tab ||
        tab.modelSelectionMode !== 'auto' ||
        tab.model !== model ||
        !isSamePersistedValue(
          tab.autoRoutedModels ?? null,
          picked.autoRoutedModels ?? null,
        )
      )
        return [];
      const patch = { ...undo };
      for (const key of Object.keys(undo))
        if (
          !isSamePersistedValue(
            Reflect.get(tab, key) ?? null,
            Reflect.get(picked, key),
          )
        )
          Reflect.deleteProperty(patch, key);
      return [{ type: 'tab.metadata_patched', tabId: chatId, patch }];
    },
    { source: 'renderer-command', chatIds: [chatId] },
  );
}

async function chooseOnce(
  repository: Repository,
  input: AutoTurnInput,
  choose: DaemonAutoModel | undefined,
): Promise<CoreChatTurnLaunchIntent | undefined> {
  const { scope, chatId, messageId, intent } = input;
  const source = await autoTurnSource(repository, input);
  if (!source) throw new AutoModelRefusedError('notApplied');
  const { tab, text, files } = source;
  const settled = settledModel(tab, input);
  if (settled) {
    await input.spoken?.requireTools(settled);
    return settled;
  }
  if (intent.model.thinkingLevel === 'persistent')
    throw new AutoModelRefusedError('persistent');
  if (intent.model.speed === 'ultrafast')
    throw new AutoModelRefusedError('speed');
  if (!choose) throw new AutoModelRefusedError('unserved');
  const resolution = await choose({
    projectId: scope.projectId,
    tab,
    request: {
      userMessageId: messageId,
      text,
      ...((intent.model.selectedModelId ?? tab.model) && {
        model: intent.model.selectedModelId ?? tab.model,
      }),
      planMode: intent.mode?.planMode ?? tab.planMode === true,
      approvalMode: intent.approval.mode,
      ...(intent.mode?.codexProposalMode && {
        codexProposalMode: intent.mode.codexProposalMode,
      }),
      ...(intent.model.thinkingLevel !== null && {
        thinkingLevel: intent.model.thinkingLevel,
      }),
      ...files,
    },
    fast: intent.model.speed === 'fast',
    owner: chatOwner(tab, input.owner),
    ...(input.leaveOut && { leaveOut: input.leaveOut }),
    ...(input.signal && { signal: input.signal }),
  });
  const provider = daemonModelPin(resolution.modelId)?.harness;
  if (!provider) throw new AutoModelRefusedError('notApplied');
  const chosen = withModel(intent, resolution.modelId);
  const project = (now: ChatTab): ChatTab => {
    const currentHarness = daemonModelPin(now.model ?? '')?.harness;
    return reduceChatSetModelTab({
      tab: now,
      command: {
        model: resolution.modelId,
        providerType: provider,
        ...(!resolution.durableLoss && {
          preserveModelSelectionMode: true as const,
        }),
        autoRoutedMessageId: messageId,
      },
      policy: {
        ...NATIVE_POLICY,
        currentHarness,
        targetHarness: provider,
        resolveSavedTargetHarness: () => undefined,
      },
    });
  };
  const checkedRevision = await input.spoken?.requireTools(chosen, project);
  const timestamp = (input.now ?? Date.now)();
  const applied: {
    pick?: { readonly picked: TabPatch; readonly undo: TabPatch } | undefined;
  } = {};
  await repository.transactWith(
    scope,
    (current, revision, transaction) => {
      applied.pick = undefined;
      const record = transaction.turnLaunchAttempts?.forMessage(
        chatId,
        messageId,
      );
      const now = current.tabsFile.tabs.find(({ id }) => id === chatId);
      if (
        !now ||
        now.kind === 'file' ||
        now.modelSelectionMode !== 'auto' ||
        now.model !== tab.model ||
        record?.attemptRef !== input.attemptRef ||
        record.state !== 'admitted' ||
        record.stopRequestId !== undefined
      )
        return [];
      if (checkedRevision !== undefined && checkedRevision !== revision)
        throw new AutoModelRefusedError('tools');
      const next = project(now);
      const notice =
        resolution.attribution.outcome === 'fallback' &&
        fallbackNotice(resolution.modelId, resolution.durableLoss, timestamp);
      const picked = buildTabMetadataPatch(now, next);
      applied.pick = { picked, undo: buildTabMetadataPatch(next, now) };
      return [
        { type: 'tab.metadata_patched', tabId: chatId, patch: picked },
        ...(notice
          ? [{ type: 'message.upserted' as const, chatId, message: notice }]
          : []),
      ];
    },
    { source: 'renderer-command', chatIds: [chatId] },
  );
  const { pick } = applied;
  if (!pick) return undefined;
  input.onPicked?.(() =>
    takePickBack(repository, input, resolution.modelId, pick),
  );
  return chosen;
}
