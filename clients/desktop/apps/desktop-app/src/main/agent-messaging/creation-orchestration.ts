import {
  modelDefaultsScope,
  type ModelDefaultsScope,
} from '@canopy/core-runtime/node/preferences/domain';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { readCoworkFolderMissing } from '@canopy/protocol/canopy-core';
import {
  resolveBotEffectTarget,
  runResolvedBotEffect,
} from '../bots/bot-effect-admission';
import { isBotPrimaryScopeTask } from '../bots/primary-chat';
import { removeUnstartedWorkEntry } from '../lib/cowork-work-entries';
import { ChatSendCommitRefusedError } from '../services/chat-dispatch-authorization';
import {
  assertCoworkWorkspaceRootPresent,
  CoworkFolderMissingError,
} from '../lib/cowork-folder-guard';
import { randomUUID } from 'node:crypto';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isDeepStrictEqual } from 'node:util';
import {
  parseChatCreationAction,
  type ChatCreationAction,
  type CreatedTaskChatReceipt,
} from '@canopy/desktop-shared/lib/chat-send-actions';
import { mergeAgentModelConfig } from '@canopy/execution-engine/lib/codex-speed';
import {
  getProviderForChatModel,
  type ChatCommand,
  type ChatCommandEnvelope,
  type ChatCommandExecutionOptions,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import {
  assertBotChatScope,
  readPersonSendPrimaryChatId,
} from '../bots/bot-chat-scope';
import type { TaskCreator } from '@canopy/desktop-shared/types';
import {
  AgentChatSendError,
  authorizeAgentChatBots,
  requireReadyBotForAgent,
  canonicalSource,
  dispatchAgentChatSend,
  isDefiniteOperationRefusal,
  pipelineDiscoveryCaller,
  type AgentChatSendContext,
  type PipelineNativeGrantSeed,
  type PipelineNewChatSeed,
} from './send-orchestration';
import type {
  AgentSenderRuntimeSource,
  PipelineSenderSource,
} from './sender-context';
import { isAutomationRunSource } from './automation-run-source';
import {
  isNewChatLimitedToAsk,
  LIMITED_BOT_SCHEDULE_MODE,
} from '../automations/bot-schedule-access';
import { MessageSavedWithoutTurnError } from './message-saved-error';
import {
  agentOriginChatLabel,
  isAgentSenderContextError,
  resolveAgentSenderIdentity,
  revalidatePipelineAgentOrigin,
  sendingTurnBotModeOrigins,
} from './sender-context';
import type { BotStartHold } from '../bots/bot-work-limit';
import type { ProjectDiscoveryCaller } from '../project-discovery';
import { requireAuthorizedProject } from '../project-discovery/owner-policy';
import { listDiscoverableTaskIds } from '../project-discovery/chats-list';
import { DiscoveryError } from '../project-discovery/errors';
import { readTaskChatTargets } from '../project-discovery/runtime-state';
import { readBotEntries } from '../project-discovery/bots/target';
import { requireBot } from '../project-discovery/bots/registry';
import {
  createWorkEntry,
  removeWorkEntryRow,
} from '../lib/cowork-work-entries';
import { ensureCoworkHomeScaffold } from '../lib/chat-project-utils';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import { getActiveDesktopRuntime } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  createChatCommandDispatchOptions,
  dispatchTrustedChatCommand,
  type DispatchChatCommandOptions,
} from '../canopy-runtime/core-chat-command-adapter';
import { getChatStateCommandPort } from '../ipc/chat-state';
import type { CreationModelSelection } from './creation-model';
import type { RemoteCreateTabSeed } from '../remote-control/host/remote-chat-create';

export function agentChatCreationDispatchOptions(
  executionOptions: ChatCommandExecutionOptions,
): DispatchChatCommandOptions | undefined {
  const port = getChatStateCommandPort();
  if (!port) return undefined;
  return {
    ...createChatCommandDispatchOptions(port, getActiveDesktopRuntime(), {
      principalId: 'local-desktop-user',
      clientInstanceId: 'agent-chat-creation',
      authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
      interfaceKind: 'mcp',
      grants: ['core.chat.write'],
    }),
    executionOptions,
  };
}

function seedAppliesToBotChat(
  seed: PipelineNewChatSeed,
  automationOwnChat: boolean,
): boolean {
  if (seed.interfaceMode !== undefined) return false;
  return (
    automationOwnChat ||
    (seed.model === undefined &&
      seed.providerType === undefined &&
      seed.pluginSelections === undefined)
  );
}

function seedIsGranted(
  seed: PipelineNewChatSeed,
  grant: PipelineNativeGrantSeed,
  projectChat: boolean,
): boolean {
  return (
    (grant.pluginSelections !== undefined ||
      (!projectChat && grant.model !== undefined)) &&
    seed.approvalMode === grant.approvalMode &&
    isDeepStrictEqual(seed.pluginSelections, grant.pluginSelections) &&
    (projectChat || seed.model === grant.model)
  );
}

function definedSeed(
  seed: PipelineNewChatSeed | undefined,
): PipelineNewChatSeed | undefined {
  if (!seed) return undefined;
  const defined: PipelineNewChatSeed = {
    ...(seed.model !== undefined ? { model: seed.model } : {}),
    ...(seed.providerType !== undefined
      ? { providerType: seed.providerType }
      : {}),
    ...(seed.modelConfig !== undefined
      ? { modelConfig: seed.modelConfig }
      : {}),
    ...(seed.planMode !== undefined ? { planMode: seed.planMode } : {}),
    ...(seed.approvalMode !== undefined
      ? { approvalMode: seed.approvalMode }
      : {}),
    ...(seed.pluginSelections !== undefined
      ? { pluginSelections: seed.pluginSelections }
      : {}),
    ...(seed.interfaceMode !== undefined
      ? { interfaceMode: seed.interfaceMode }
      : {}),
  };
  return Object.keys(defined).length > 0 ? defined : undefined;
}

export async function routesOwnTaskToPrimaryScope(
  action: ChatCreationAction,
  context: Pick<AgentChatSendContext, 'caller' | 'ownTaskPrimaryTab'>,
): Promise<boolean> {
  const { caller } = context;
  if (
    context.ownTaskPrimaryTab !== true ||
    caller.kind !== 'app_advisor' ||
    caller.source.projectId !== APP_ADVISOR_PROJECT_ID ||
    action.type !== 'bots.create_task' ||
    action.botId !== APP_ADVISOR_BOT_ID
  )
    return false;
  return (await readPersonSendPrimaryChatId(APP_ADVISOR_BOT_ID)) !== null;
}

function isDefiniteFirstMessageRefusal(
  error: unknown,
  { fixedIds, caller }: AgentChatSendContext,
): boolean {
  if (error instanceof AgentChatSendError)
    return (
      fixedIds === undefined &&
      !(caller.kind === 'app_advisor' && error.code === 'target_not_ready')
    );
  return isDefiniteOperationRefusal(error);
}

export async function dispatchAgentChatCreation(
  action: ChatCreationAction,
  context: AgentChatSendContext,
): Promise<CreatedTaskChatReceipt> {
  try {
    let createdBy: TaskCreator | undefined;
    const ownTab = await routesOwnTaskToPrimaryScope(action, context);
    const receipt = await create(
      action,
      context,
      (creator) => {
        createdBy = creator;
      },
      ownTab,
    );
    if (
      createdBy === undefined ||
      !receipt.taskCreated ||
      !('projectId' in receipt.address)
    )
      return receipt;
    const { startCreationMonitorInDaemon } =
      await import('../lib/daemon-bots-route');
    const monitoring = await startCreationMonitorInDaemon(createdBy, {
      projectId: receipt.address.projectId,
      taskId: receipt.address.taskId,
      title: 'title' in action ? (action.title?.trim() ?? null) : null,
    });
    return { ...receipt, monitoring };
  } catch (error) {
    if (isAgentSenderContextError(error)) {
      const hidden =
        error.code === 'owner_boundary' ||
        error.code === 'authorization_conflict';
      throw new AgentChatSendError(
        hidden ? 'not_found' : error.code,
        hidden ? 'The target chat is not available.' : error.message,
      );
    }
    if (error instanceof DiscoveryError)
      throw new AgentChatSendError(
        error.code === 'advisor_access_disabled'
          ? 'advisor_access_disabled'
          : error.code === 'unsupported_action'
            ? 'unsupported_action'
            : 'not_found',
        error.code === 'unsupported_action'
          ? error.message
          : 'The target chat is not available.',
      );
    if (error instanceof CoworkFolderMissingError)
      throw new AgentChatSendError(error.code, error.message, error);
    if (error instanceof ChatSendCommitRefusedError) throw error;
    if (error instanceof AgentChatSendError) throw error;
    if (error instanceof MessageSavedWithoutTurnError) throw error;
    logMainProcessWarn('[agent-create] Creation failed unexpectedly:', error);
    throw new AgentChatSendError(
      'target_not_ready',
      'Creation or initial input could not be confirmed. Discover the task and chat before retrying; do not resend a possibly accepted input.',
    );
  }
}

async function agentPluginRefusal(
  agentOrigin: AgentSenderRuntimeSource,
  source: PipelineSenderSource,
): Promise<string> {
  const chat = await agentOriginChatLabel(agentOrigin);
  const agent = chat ? `the agent in ${chat}` : 'an agent';
  const scheduled = isAutomationRunSource(source);
  const { isLocalUserPipeline } =
    await import('../pipelines/pipeline-owner-policy');
  const savable =
    source.kind !== 'automation' && isLocalUserPipeline(source.pipelineId);
  const because = `Couldn't choose plugins for the new chat because this run acts for ${agent}`;
  if (scheduled)
    return savable
      ? `${because}, as an agent wrote this workflow or its schedule. To make its runs yours, choose Make yours on the workflow's page if it's offered, or edit the workflow's steps and save them.`
      : `${because}, as an agent wrote this schedule. To make its runs yours, remove the schedule and add it again yourself.`;
  return savable
    ? `${because}, as an agent wrote this workflow or started this run. To make it yours, choose Make yours on the workflow's page if it's offered, then run it yourself.`
    : `${because}, as an agent started this run. To choose plugins, run the workflow yourself.`;
}

function seedSignInProvider(
  seed: object,
): 'claude' | 'codex' | 'either' | undefined {
  const provider: unknown = Reflect.get(seed, 'signInProvider');
  return provider === 'claude' || provider === 'codex' || provider === 'either'
    ? provider
    : undefined;
}

async function noteDefaultLaneCreditsRefusal(
  projectId: string,
  userMessageId: string,
  signInProvider: 'claude' | 'codex' | 'either' | undefined,
  workOwner: WorkOwner | undefined,
): Promise<void> {
  const [{ confirmDefaultLaneCreditsRefusal }, { noteSendCreditsRefusal }] =
    await Promise.all([
      import('../lib/default-model-lane-resolver'),
      import('../lib/send-billing-refusal'),
    ]);
  const credits = await confirmDefaultLaneCreditsRefusal(
    projectId,
    signInProvider,
    workOwner,
  ).catch(() => undefined);
  if (credits !== undefined) noteSendCreditsRefusal(userMessageId, credits);
}

async function runWorkOwner(
  trusted: AgentChatSendContext['caller'],
  projectId: string,
): Promise<WorkOwner | undefined> {
  if (trusted.kind !== 'pipeline') return undefined;
  const { owner: runOwner } = trusted.source;
  if (runOwner.kind !== 'organization' && runOwner.kind !== 'personal')
    return undefined;
  const { resolveRunWorkOwner, RUN_OWNER_NOT_BILLABLE } =
    await import('../agents/work-owner');
  const owner = await resolveRunWorkOwner(projectId, runOwner);
  if (owner === undefined)
    throw new AgentChatSendError('target_not_ready', RUN_OWNER_NOT_BILLABLE);
  return owner;
}

async function resolveDefaultCreationSeed(
  projectId: string,
  scope: ModelDefaultsScope,
  unattended: boolean,
  sendsFirstMessage: boolean,
  workOwner: WorkOwner | undefined,
): Promise<RemoteCreateTabSeed | { noDispatchableModel: string }> {
  const [
    { resolveRemoteCreateTabSeed },
    lanes,
    { requireSavedLocalDefaultKept },
  ] = await Promise.all([
    import('../remote-control/host/remote-chat-create'),
    import('../lib/default-model-lane-resolver'),
    import('../lib/saved-local-default'),
  ]);
  try {
    const keepSavedLocalDefault = sendsFirstMessage
      ? await requireSavedLocalDefaultKept(scope)
      : undefined;
    const seed = await resolveRemoteCreateTabSeed(projectId, undefined, {
      approvalCompatibleDefault: unattended,
      ...(workOwner && { workOwner }),
    });
    if (!('noDispatchableModel' in seed)) keepSavedLocalDefault?.(seed.model);
    return seed;
  } catch (error) {
    if (!(error instanceof lanes.NoDispatchableModelError)) throw error;
    return { noDispatchableModel: error.missing };
  }
}

function creatorOf(
  trusted: AgentChatSendContext['caller'],
  sourceProjectId: string | undefined,
): TaskCreator | undefined {
  const projectId =
    trusted.kind === 'app_advisor'
      ? sourceProjectId
      : trusted.kind === 'pipeline'
        ? trusted.source.agentOrigin?.projectId
        : undefined;
  const botId = projectId === undefined ? null : botIdForProjectId(projectId);
  return botId === null ? undefined : { kind: 'bot', botId };
}

async function create(
  input: ChatCreationAction,
  context: AgentChatSendContext,
  noteCreator: (creator: TaskCreator) => void,
  ownTab = false,
): Promise<CreatedTaskChatReceipt> {
  const parsed = parseChatCreationAction(input);
  if (!parsed.ok)
    throw new AgentChatSendError('validation_failed', parsed.message);
  const action = parsed.action;
  const trusted = context.caller;
  if (context.turnOverride)
    throw new AgentChatSendError(
      'validation_failed',
      'A new chat takes its settings from its seed.',
    );
  let source: AgentSenderRuntimeSource | undefined;
  let caller: ProjectDiscoveryCaller;
  const newChatSeed =
    trusted.kind === 'pipeline' ? definedSeed(context.newChatSeed) : undefined;
  const agentOriginated =
    trusted.kind === 'pipeline' && trusted.source.agentOrigin !== undefined;
  const unattended =
    trusted.kind === 'pipeline' && isAutomationRunSource(trusted.source);
  const automationRun = unattended && !agentOriginated;
  const projectAction =
    action.type === 'projects.create_task' ||
    action.type === 'projects.create_task_chat';
  if (context.primaryScopeTab === true && !automationRun)
    throw new AgentChatSendError(
      'unsupported_action',
      'Only an automation run creates a chat in the Primary scope.',
    );
  const ownPrimaryTab =
    ownTab &&
    trusted.kind === 'app_advisor' &&
    action.type === 'bots.create_task';
  const primaryScopeTab = context.primaryScopeTab === true || ownPrimaryTab;
  const ownTabTitle =
    ownPrimaryTab && action.type === 'bots.create_task'
      ? action.title?.trim() || undefined
      : undefined;
  const nativeGrant =
    trusted.kind === 'pipeline' &&
    agentOriginated &&
    isAutomationRunSource(trusted.source) &&
    newChatSeed !== undefined &&
    context.nativeGrant !== undefined &&
    seedIsGranted(newChatSeed, context.nativeGrant, projectAction)
      ? context.nativeGrant
      : undefined;
  const declaredApprovalMode = agentOriginated
    ? newChatSeed?.approvalMode
    : undefined;
  if (trusted.kind === 'pipeline') {
    caller = pipelineDiscoveryCaller(trusted.source);
  } else {
    source = await canonicalSource(trusted.source);
    if (
      (trusted.kind === 'app_advisor') !== isBotProjectId(source.projectId) ||
      (ownPrimaryTab && source.projectId !== APP_ADVISOR_PROJECT_ID)
    )
      throw new AgentChatSendError(
        'validation_failed',
        'The trusted sender runtime is inconsistent.',
      );
    caller =
      trusted.kind === 'app_advisor'
        ? { kind: 'app_advisor', chatId: source.chatId }
        : { kind: 'project_agent', ...source };
  }
  const effectTarget = resolveBotEffectTarget(action);
  if (effectTarget.kind === 'unresolved')
    throw new AgentChatSendError(
      'not_found',
      'The target chat is not available.',
    );
  const botAdmission = await authorizeAgentChatBots(action, trusted, caller);
  if (source) await resolveAgentSenderIdentity(source);
  if (trusted.kind === 'pipeline' && trusted.source.agentOrigin)
    await revalidatePipelineAgentOrigin(
      trusted.source.agentOrigin,
      trusted.source.owner,
      projectAction ? action.projectId : requireBot(action.botId).projectId,
    );
  const actionModel =
    action.type === 'projects.create_task' ||
    action.type === 'projects.create_task_chat'
      ? action.model
      : undefined;
  const actionHarness =
    action.type === 'projects.create_task' ||
    action.type === 'projects.create_task_chat'
      ? action.executionHarness
      : undefined;
  if (actionModel !== undefined && newChatSeed?.model !== undefined)
    throw new AgentChatSendError(
      'validation_failed',
      'A new chat takes its model from the action or its seed, not both.',
    );
  if (actionHarness !== undefined && actionModel === undefined)
    throw new AgentChatSendError(
      'validation_failed',
      'executionHarness needs model: name the model from models.list it applies to.',
    );
  const requestedModel = actionModel ?? newChatSeed?.model;
  let taskId = ownPrimaryTab
    ? BOT_PRIMARY_SCOPE_ID
    : 'taskId' in action
      ? action.taskId
      : trusted.kind === 'pipeline' && context.plannedTaskId !== undefined
        ? context.plannedTaskId
        : randomUUID();
  if (
    newChatSeed?.pluginSelections !== undefined &&
    trusted.kind === 'pipeline' &&
    trusted.source.agentOrigin &&
    nativeGrant === undefined
  )
    throw new AgentChatSendError(
      'authorization_conflict',
      await agentPluginRefusal(trusted.source.agentOrigin, trusted.source),
    );
  if (
    newChatSeed &&
    !projectAction &&
    !seedAppliesToBotChat(
      newChatSeed,
      automationRun || nativeGrant !== undefined,
    )
  )
    throw new AgentChatSendError(
      'unsupported_action',
      'Orchestrator chats accept only thinking effort, fast mode, plan mode and approval mode.',
    );
  let selection: CreationModelSelection | undefined;
  let projectId: string;
  let codeProject = false;
  let codeTask = false;
  let workOwner: WorkOwner | undefined;
  let workspaceKind: 'single-repo' | 'multi-repo' = 'single-repo';
  const createTaskAction =
    action.type === 'projects.create_task' ? action : undefined;
  const createdBy = createTaskAction
    ? creatorOf(trusted, source?.projectId)
    : undefined;
  if (createdBy) noteCreator(createdBy);
  const projectCreation =
    action.type === 'projects.create_task' ||
    action.type === 'projects.create_task_chat'
      ? action
      : undefined;
  const thinkingLevel = projectCreation?.thinkingLevel;
  const chatTitle =
    action.type === 'projects.create_task_chat'
      ? action.title?.trim() || undefined
      : undefined;
  if (projectAction) {
    const project = await requireAuthorizedProject(action.projectId, caller);
    codeTask = createTaskAction !== undefined && project.type !== 'cowork';
    if (codeTask && trusted.kind !== 'project_root')
      throw new AgentChatSendError(
        'unsupported_action',
        trusted.kind === 'app_advisor'
          ? 'Nothing was created: from this chat, start work in a code project with worktree.create, then start its chat with projects.create_task_chat.'
          : 'Code tasks are created with projects.create_task from a project chat.',
      );
    if (
      createTaskAction &&
      !codeTask &&
      (createTaskAction.branchName ??
        createTaskAction.baseBranch ??
        createTaskAction.baseTaskId) !== undefined
    )
      throw new AgentChatSendError(
        'validation_failed',
        'branchName, baseBranch and baseTaskId apply only to code projects.',
      );
    if (project.config?.type === 'multi-repo') workspaceKind = 'multi-repo';
    if (project.readiness !== 'ready')
      throw new AgentChatSendError(
        'target_not_ready',
        'The project is not ready.',
      );
    projectId = project.projectId;
    workOwner = await runWorkOwner(trusted, projectId);
    codeProject = project.type !== 'cowork';
    const knownTaskId =
      action.type === 'projects.create_task_chat'
        ? action.taskId
        : createTaskAction?.baseTaskId;
    if (
      knownTaskId !== undefined &&
      !(await listDiscoverableTaskIds(projectId, project.type)).includes(
        knownTaskId,
      )
    )
      throw new AgentChatSendError('not_found', 'The task is not available.');
    if (requestedModel !== undefined) {
      const { resolveCreationModelSelection } =
        await import('./creation-model');
      selection = await resolveCreationModelSelection(
        requestedModel,
        { projectId, taskId },
        {
          ...(unattended ? { approvalCompatibleDefault: true } : {}),
          ...(workOwner && { workOwner }),
          ...(action.initialMessage !== undefined
            ? { keepSavedLocalDefault: true }
            : {}),
          ...(actionHarness === undefined
            ? {}
            : { executionHarness: actionHarness }),
        },
      );
      if (
        selection.executionHarness !== undefined &&
        getProviderForChatModel(selection.model, selection.executionHarness) ===
          undefined
      )
        throw new AgentChatSendError(
          'validation_failed',
          `No provider is available for model "${requestedModel}" on the ${selection.executionHarness} harness.`,
        );
    }
    if (project.type === 'cowork') {
      await assertCoworkWorkspaceRootPresent(projectId);
      await ensureCoworkHomeScaffold(projectId);
    }
  } else {
    const bot = await requireReadyBotForAgent(action.botId, caller);
    projectId = bot.projectId;
    if (primaryScopeTab) {
      if (
        bot.botId !== APP_ADVISOR_BOT_ID ||
        (ownPrimaryTab
          ? action.type !== 'bots.create_task'
          : action.type !== 'bots.create_task_chat' ||
            action.taskId !== BOT_PRIMARY_SCOPE_ID)
      )
        throw new AgentChatSendError(
          'unsupported_action',
          "Only an automation's chat in the Orchestrator's Primary scope is created here.",
        );
      try {
        await assertBotChatScope(
          { projectId, worktreeId: BOT_PRIMARY_SCOPE_ID },
          'create',
        );
      } catch (error) {
        throw new AgentChatSendError(
          'target_not_ready',
          error instanceof Error
            ? error.message
            : "The Orchestrator's Primary chat is not available.",
        );
      }
    } else if (
      action.type === 'bots.create_task_chat' &&
      isBotPrimaryScopeTask(bot.botId, action.taskId)
    )
      throw new AgentChatSendError(
        'unsupported_action',
        'The home scope is not a Task. Create a Task with bots.create_task.',
      );
    if (action.type === 'bots.create_task_chat' && !primaryScopeTab) {
      const entries = await readBotEntries(bot.botId);
      await runResolvedBotEffect(effectTarget, botAdmission, () => {
        if (!entries.some((entry) => entry.id === action.taskId))
          throw new AgentChatSendError(
            'not_found',
            'The task is not available.',
          );
      });
    }
  }

  const taskCreated =
    !ownPrimaryTab &&
    (action.type === 'projects.create_task' ||
      action.type === 'bots.create_task');
  let chatId: string | undefined;
  let replayedTab = false;
  let replayedHarness: string | undefined;
  const fixedTabId = context.fixedIds?.tabId;
  if (!taskCreated && fixedTabId) {
    const { targets } = await readTaskChatTargets(projectId, taskId);
    const replayed = targets.find(({ chatId: id }) => id === fixedTabId);
    if (replayed) {
      if (!replayed.acceptsInput)
        throw new AgentChatSendError(
          'target_not_ready',
          'The chat this step created is no longer available.',
        );
      chatId = fixedTabId;
      replayedTab = true;
      replayedHarness = replayed.executionHarness;
    }
  }
  const replacesStarter =
    context.reuseStarterChat === true &&
    trusted.kind === 'pipeline' &&
    isAutomationRunSource(trusted.source);
  if (
    !taskCreated &&
    !selection &&
    thinkingLevel === undefined &&
    chatTitle === undefined &&
    !replayedTab &&
    !newChatSeed &&
    context.newChat !== true &&
    !replacesStarter &&
    !primaryScopeTab
  ) {
    const { isReusableEmptyChat, isInheritedAntigravityChat } =
      await import('../services/chat-service');
    const { holdsInheritedHostedModel, isSavedDefaultModelLocal } =
      await import('../lib/saved-local-default');
    const skipsInheritedHostedTabs =
      projectAction &&
      action.initialMessage !== undefined &&
      (await isSavedDefaultModelLocal(
        modelDefaultsScope({ coworkProject: !codeProject }),
      ));
    const { targets } = await readTaskChatTargets(projectId, taskId);
    chatId = targets.find(
      (target) =>
        target.acceptsInput &&
        !(unattended && isInheritedAntigravityChat(target.reuse)) &&
        !(
          skipsInheritedHostedTabs && holdsInheritedHostedModel(target.reuse)
        ) &&
        !(
          source &&
          source.projectId === projectId &&
          source.worktreeId === taskId &&
          source.chatId === target.chatId
        ) &&
        isReusableEmptyChat(target.reuse),
    )?.chatId;
  }
  const chatCreated = replayedTab
    ? context.fixedIds?.reusedTab !== true
    : chatId === undefined;
  let starterTabId: string | undefined;
  if (
    chatCreated &&
    !replayedTab &&
    !taskCreated &&
    replacesStarter &&
    !primaryScopeTab
  ) {
    const { isReusableEmptyChat } = await import('../services/chat-service');
    const { tabCount, targets } = await readTaskChatTargets(projectId, taskId);
    const [only] = targets;
    if (
      tabCount === 1 &&
      only !== undefined &&
      only.acceptsInput &&
      isReusableEmptyChat(only.reuse)
    )
      starterTabId = only.chatId;
  }
  let allocatedEntry = false;
  let allocatedEntryCreatedAt: string | undefined;
  let ambiguousInput = false;
  let madeChat = false;
  let firstMessageRefused = false;
  const botHold: BotStartHold | undefined =
    createdBy !== undefined &&
    trusted.kind === 'app_advisor' &&
    action.initialMessage !== undefined &&
    !projectCreation?.watchers?.length
      ? { projectId, taskId, held: false }
      : undefined;
  const dispatchCreationCommand = async (
    commandId: string,
    command: ChatCommand,
    guardCommit = true,
  ): ReturnType<typeof dispatchTrustedChatCommand> => {
    const options = agentChatCreationDispatchOptions({
      preserveActiveTab: true,
      ...(guardCommit && context.beforeCommit
        ? { beforeCommit: context.beforeCommit }
        : {}),
    });
    if (!options)
      throw new AgentChatSendError(
        'target_not_ready',
        'Chat command dispatch is unavailable.',
      );
    const result = await runResolvedBotEffect(
      effectTarget,
      botAdmission,
      (assertCurrent) =>
        dispatchTrustedChatCommand(
          {
            schemaVersion: 1,
            commandId,
            projectId,
            worktreeId: taskId,
            command,
          } satisfies ChatCommandEnvelope,
          {
            ...options,
            executionOptions: {
              ...options.executionOptions,
              ...(botAdmission || primaryScopeTab
                ? {
                    canCommitCreate: (): boolean =>
                      (!botAdmission || assertCurrent()) &&
                      (!primaryScopeTab ||
                        isBotPrimaryScopeTask(
                          APP_ADVISOR_BOT_ID,
                          BOT_PRIMARY_SCOPE_ID,
                        )),
                  }
                : {}),
            },
          },
        ),
    );
    botAdmission?.assertCurrent();
    return result;
  };
  const pinHarness = async (
    tabId: string,
    executionHarness: NonNullable<CreationModelSelection['executionHarness']>,
    model: CreationModelSelection['model'],
  ): Promise<void> => {
    const providerType = getProviderForChatModel(model, executionHarness);
    if (providerType === undefined)
      throw new AgentChatSendError(
        'target_not_ready',
        `No provider is available for model "${model}".`,
      );
    const pinned = await runResolvedBotEffect(effectTarget, botAdmission, () =>
      dispatchCreationCommand(randomUUID(), {
        type: 'chat.set_model',
        tabId,
        model,
        providerType,
        executionHarness,
      }),
    );
    if (pinned.outcome !== 'applied' && pinned.outcome !== 'already_applied')
      throw new AgentChatSendError(
        'target_not_ready',
        pinned.reason ?? 'The target refused the execution harness.',
      );
  };
  try {
    if (chatCreated && !replayedTab) {
      let seed: Omit<
        Extract<ChatCommand, { type: 'chat.create_tab' }>,
        'type' | 'tabId'
      > = {};
      if (projectAction) {
        const seedModel = selection?.model;
        const seedProvider =
          seedModel !== undefined && selection?.executionHarness !== undefined
            ? getProviderForChatModel(seedModel, selection.executionHarness)
            : undefined;
        const defaults = seedModel
          ? await (
              await import('./creation-model')
            ).resolveCreationModelSeed(
              projectId,
              seedModel,
              selection?.fromDestinationDefault,
              seedProvider,
              {
                ...(unattended && { approvalCompatibleDefault: true }),
                ...(workOwner && { workOwner }),
              },
            )
          : await resolveDefaultCreationSeed(
              projectId,
              modelDefaultsScope({ coworkProject: !codeProject }),
              unattended,
              action.initialMessage !== undefined,
              workOwner,
            );
        if ('noDispatchableModel' in defaults) {
          const userMessageId = context.fixedIds?.userMessageId;
          if (
            userMessageId !== undefined &&
            defaults.noDispatchableModel === 'billing-lane'
          )
            await noteDefaultLaneCreditsRefusal(
              projectId,
              userMessageId,
              seedSignInProvider(defaults),
              workOwner,
            );
          throw new AgentChatSendError(
            'target_not_ready',
            'No model is available for a new chat.',
          );
        }
        if (
          newChatSeed?.providerType !== undefined &&
          newChatSeed.providerType !== defaults.providerType
        )
          throw new AgentChatSendError(
            'validation_failed',
            'A new chat’s provider must match its model.',
          );
        const { model: _seedModel, ...seedSettings } = newChatSeed ?? {};
        void _seedModel;
        const {
          aiCreditsRouting: _routing,
          subscriptionBillingOverride: _override,
          ...unbilledDefaults
        } = defaults;
        void _routing;
        void _override;
        seed = {
          ...(automationRun ? unbilledDefaults : defaults),
          ...seedSettings,
          ...(newChatSeed?.modelConfig
            ? {
                modelConfig: mergeAgentModelConfig(
                  defaults.modelConfig,
                  newChatSeed.modelConfig,
                ),
              }
            : {}),
        };
        if (chatTitle !== undefined) seed = { ...seed, title: chatTitle };
        if (thinkingLevel !== undefined) {
          const { assertCreationThinkingLevel } =
            await import('./creation-model');
          await assertCreationThinkingLevel(
            thinkingLevel,
            requestedModel ?? seed.model,
            { projectId, taskId },
            seed,
            selection?.executionHarness,
          );
          if (thinkingLevel === 'persistent') delete seed.defaultStampModel;
          seed = {
            ...seed,
            modelConfig: mergeAgentModelConfig(seed.modelConfig, {
              thinkingLevel,
            }),
          };
        }
        if (codeTask && createTaskAction) {
          if (action.initialMessage !== undefined)
            await context.startPrecheck?.(projectId);
          const { agentChatInterfacePresent, AGENT_CHAT_INTERFACE_TEXTS } =
            await import('../canopy-tools/agent-chat-interface');
          if (
            !source ||
            !agentChatInterfacePresent({
              projectId: source.projectId,
              worktreeId: source.worktreeId,
              chatId: source.chatId,
              action: {
                type: 'worktree.create',
                workspaceId: projectId,
                select: false,
              },
            })
          )
            throw new AgentChatSendError(
              'target_not_ready',
              AGENT_CHAT_INTERFACE_TEXTS.needsWindow,
            );
          const { createAgentTaskWorktree } =
            await import('./creation-worktree');
          const { botTurnMayMovePerson } =
            await import('../app-advisor/presentation-held-back');
          taskId = await createAgentTaskWorktree({
            projectId,
            workspaceKind,
            branchName: createTaskAction.branchName,
            baseBranch: createTaskAction.baseBranch,
            baseTaskId: createTaskAction.baseTaskId,
            ...(createdBy ? { createdBy } : {}),
            ...(botTurnMayMovePerson(source) ? {} : { background: true }),
          });
          const title = createTaskAction.title?.trim();
          if (title) seed = { ...seed, title };
        }
        const granted =
          declaredApprovalMode !== undefined
            ? await (
                await import('./turn-override')
              ).resolveAutomationApprovalMode(projectId, declaredApprovalMode)
            : undefined;
        const started =
          granted === undefined
            ? await context.startAdmission?.(
                { workspaceId: projectId, worktreeId: taskId },
                action.initialMessage !== undefined,
                codeTask,
              )
            : undefined;
        if (granted !== undefined) seed = { ...seed, approvalMode: granted };
        if (started) {
          seed = {
            ...seed,
            approvalMode: started.approvalMode,
            ...(started.selectedRepoId
              ? { selectedRepoId: started.selectedRepoId }
              : {}),
          };
        } else if (trusted.kind === 'app_advisor' && source && !granted) {
          const [{ botModeStartedChatMode }, { resolvePersistedApprovalMode }] =
            await Promise.all([
              import('../app-advisor/bot-mode-gate'),
              import('../lib/approval-mode-resolution'),
            ]);
          const mode =
            seed.approvalMode ??
            (await resolvePersistedApprovalMode(projectId, taskId));
          const startMode = await botModeStartedChatMode(mode, {
            ...source,
            chatTurn: true,
          });
          if (startMode !== mode) seed = { ...seed, approvalMode: startMode };
        }
      } else if (newChatSeed) {
        seed = { ...newChatSeed };
      }
      if (
        trusted.kind === 'pipeline' &&
        (await isNewChatLimitedToAsk(trusted.source))
      )
        seed = { ...seed, approvalMode: LIMITED_BOT_SCHEDULE_MODE };
      if (ownTabTitle !== undefined) seed = { ...seed, title: ownTabTitle };
      if (taskCreated && !codeTask) {
        const title = 'title' in action ? action.title?.trim() : undefined;
        const created = await runResolvedBotEffect(
          effectTarget,
          botAdmission,
          (assertCurrent) =>
            createWorkEntry(projectId, {
              id: taskId,
              createdAt: new Date().toISOString(),
              ...(title ? { title } : {}),
              ...(createdBy ? { createdBy } : {}),
              ...(botHold ? { botHold } : {}),
              ...(botAdmission || context.beforeCommit
                ? {
                    assertCanCommit: (): void => {
                      if (botAdmission) assertCurrent();
                      context.beforeCommit?.();
                    },
                    ...(botAdmission ? { botAdmission } : {}),
                  }
                : {}),
            }).catch(async (error: unknown) => {
              const { BotWorkLimitError } =
                await import('../bots/bot-work-limit');
              if (error instanceof BotWorkLimitError)
                throw new AgentChatSendError('quota_exceeded', error.message);
              throw error;
            }),
        );
        allocatedEntry = !created.reusedExistingEmpty;
        if (allocatedEntry) allocatedEntryCreatedAt = created.entry.createdAt;
      }
      const tabId =
        taskCreated && !codeTask ? taskId : (fixedTabId ?? randomUUID());
      const createTab = { type: 'chat.create_tab' as const, tabId, ...seed };
      const dispatchCommand = dispatchCreationCommand;
      if (starterTabId !== undefined) {
        const replaced = await runResolvedBotEffect(
          effectTarget,
          botAdmission,
          () =>
            dispatchCommand(randomUUID(), {
              type: 'chat.close_tab',
              tabId: starterTabId,
              mode: 'discard_empty',
              replacementTab: createTab,
            }),
        );
        if (
          (replaced.outcome === 'applied' ||
            replaced.outcome === 'already_applied') &&
          (await readTaskChatTargets(projectId, taskId)).targets.some(
            (target) => target.chatId === tabId,
          )
        ) {
          chatId = tabId;
          madeChat = replaced.outcome === 'applied';
        }
      }
      if (chatId === undefined) {
        const result = await runResolvedBotEffect(
          effectTarget,
          botAdmission,
          () =>
            dispatchCommand(
              context.fixedIds?.createTabCommandId ?? randomUUID(),
              createTab,
            ),
        );
        if (
          result.outcome !== 'applied' &&
          result.outcome !== 'already_applied'
        )
          throw new AgentChatSendError(
            result.outcome === 'not_found' ? 'not_found' : 'target_not_ready',
            result.reason ?? 'The target refused chat creation.',
          );
        chatId = result.entityId;
        madeChat = result.outcome === 'applied';
      }
      if (chatId === undefined)
        throw new AgentChatSendError(
          'target_not_ready',
          'The created chat is not available.',
        );
      const { targets } = await readTaskChatTargets(projectId, taskId);
      if (!targets.some((target) => target.chatId === chatId))
        throw new AgentChatSendError(
          'target_not_ready',
          'The created chat is not available.',
        );
      if (selection?.executionHarness !== undefined) {
        const createdChatId = chatId;
        try {
          await pinHarness(
            createdChatId,
            selection.executionHarness,
            selection.model,
          );
        } catch (error) {
          await runResolvedBotEffect(effectTarget, botAdmission, () =>
            dispatchCommand(
              randomUUID(),
              {
                type: 'chat.close_tab',
                tabId: createdChatId,
                mode: 'discard_empty',
              },
              false,
            ),
          ).catch(() => undefined);
          if (allocatedEntryCreatedAt !== undefined)
            await removeUnstartedWorkEntry(
              projectId,
              taskId,
              allocatedEntryCreatedAt,
            ).catch(() => undefined);
          throw error;
        }
      }
    }
    if (!chatId)
      throw new AgentChatSendError(
        'target_not_ready',
        'The created chat is not available.',
      );
    if (
      replayedTab &&
      selection?.executionHarness !== undefined &&
      replayedHarness !== selection.executionHarness
    )
      await pinHarness(chatId, selection.executionHarness, selection.model);
    const address = projectAction
      ? { projectId, taskId, chatId }
      : { botId: action.botId, taskId, chatId };
    const resolvedChat = { chatId, created: chatCreated };
    await runResolvedBotEffect(effectTarget, botAdmission, () =>
      context.onChatResolved?.(resolvedChat),
    );
    const selected = selection ?? {};
    if (botHold?.held && action.initialMessage !== undefined && source) {
      const { BOT_HELD_START_MESSAGE, holdBotSend } =
        await import('../bots/bot-work-limit');
      const botModeOrigins = await sendingTurnBotModeOrigins(source);
      const receipt = await runResolvedBotEffect(
        effectTarget,
        botAdmission,
        () => ({
          address,
          taskCreated,
          chatCreated,
          ...selected,
          held: {
            reason: 'bot_work_limit' as const,
            message: BOT_HELD_START_MESSAGE,
          },
        }),
      );
      try {
        await holdBotSend(botHold, {
          source,
          projectId,
          taskId,
          chatId,
          text: action.initialMessage,
          botModeOrigins,
        });
      } catch (error) {
        throw new AgentChatSendError(
          'target_not_ready',
          "The task was created, but its first message couldn't be held. Send it with projects.send_message.",
          error instanceof Error ? error : undefined,
        );
      }
      return receipt;
    }
    if (action.initialMessage !== undefined) {
      const sendAction = projectAction
        ? {
            type: 'projects.send_message' as const,
            projectId,
            taskId,
            chatId,
            text: action.initialMessage,
            ...((trusted.kind === 'pipeline' && codeProject) || codeTask
              ? { queueForSetup: true }
              : {}),
            ...(projectCreation?.watchers
              ? { watchers: projectCreation.watchers }
              : {}),
          }
        : {
            type: 'bots.send_message' as const,
            botId: action.botId,
            taskId,
            chatId,
            text: action.initialMessage,
          };
      let answered = false;
      try {
        const accepted = await runResolvedBotEffect(
          effectTarget,
          botAdmission,
          () =>
            dispatchAgentChatSend(
              sendAction,
              codeTask && source?.projectId === projectId
                ? { ...context, startedChat: true, acceptsHeld: true }
                : { ...context, acceptsHeld: true },
            ),
        );
        answered = true;
        return await runResolvedBotEffect(effectTarget, botAdmission, () => ({
          address,
          taskCreated,
          chatCreated,
          ...selected,
          ...(accepted.disposition === 'held'
            ? { held: accepted.held }
            : { input: accepted }),
        }));
      } catch (error) {
        ambiguousInput =
          !(error instanceof AgentChatSendError) &&
          !(error instanceof ChatSendCommitRefusedError);
        firstMessageRefused =
          !answered && isDefiniteFirstMessageRefusal(error, context);
        throw error;
      }
    }
    return await runResolvedBotEffect(effectTarget, botAdmission, () => ({
      address,
      taskCreated,
      chatCreated,
      ...selected,
    }));
  } catch (error) {
    if (botHold?.held) {
      const { endPendingHold } = await import('../bots/bot-work-limit');
      endPendingHold(botHold);
    }
    const rollBackUnstartedCreation = async (): Promise<void> => {
      const removeAllocatedEntry = async (): Promise<void> => {
        if (allocatedEntryCreatedAt !== undefined)
          await removeUnstartedWorkEntry(
            projectId,
            taskId,
            allocatedEntryCreatedAt,
          );
      };
      if (madeChat && chatId) {
        const closed = await dispatchCreationCommand(
          randomUUID(),
          {
            type: 'chat.close_tab',
            tabId: chatId,
            mode: 'discard_empty',
          },
          false,
        );
        if (
          closed.outcome !== 'applied' &&
          closed.outcome !== 'already_applied' &&
          closed.outcome !== 'not_found'
        )
          throw new Error(
            closed.reason ?? 'The new chat could not be removed.',
          );
      }
      await removeAllocatedEntry();
    };
    const missingFolder = readCoworkFolderMissing(error);
    if (missingFolder) {
      try {
        await rollBackUnstartedCreation();
      } catch (cleanupError) {
        throw Object.assign(
          new AgentChatSendError(
            'cowork_folder_missing',
            `${error instanceof Error ? error.message : String(error)} Cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
            error instanceof Error ? error : undefined,
          ),
          {
            workspaceId: missingFolder.workspaceId,
            folderName: missingFolder.folderName,
          },
        );
      }
      throw error;
    }
    if (
      error instanceof ChatSendCommitRefusedError &&
      ((chatCreated && !replayedTab && chatId) ||
        allocatedEntryCreatedAt !== undefined)
    ) {
      await rollBackUnstartedCreation().catch(() => undefined);
      throw error;
    }
    if (firstMessageRefused && madeChat) {
      await rollBackUnstartedCreation().catch((cleanupError: unknown) =>
        logMainProcessWarn(
          '[agent-create] The empty chat of a refused message stays:',
          cleanupError,
        ),
      );
      throw error;
    }
    if (allocatedEntry && !ambiguousInput) {
      const empty = await readChatTabsFile(projectId, taskId).then(
        (tabs) => !tabs.tabs.some((tab) => (tab.kind ?? 'chat') === 'chat'),
        () => false,
      );
      if (empty)
        await removeWorkEntryRow(projectId, taskId).catch(() => undefined);
    }
    throw error;
  }
}
