import { readCoworkFolderMissing } from '@canopy/protocol/canopy-core';
import {
  resolveBotEffectTarget,
  runResolvedBotEffect,
} from '../bots/bot-effect-admission';
import { isBotPrimaryScopeTask } from '../bots/primary-chat';
import { removeUnstartedWorkEntry } from '../lib/cowork-work-entries';
import { getChatStateService } from '../services/chat-state-service';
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
  pipelineDiscoveryCaller,
  type AgentChatSendContext,
  type PipelineNativeGrantSeed,
  type PipelineNewChatSeed,
} from './send-orchestration';
import { noteSenderContentShared } from './sender-lineage';
import { ContentLineageUnavailableError } from '../agent-secrets/content-lineage';
import type {
  AgentSenderRuntimeSource,
  PipelineSenderSource,
} from './sender-context';
import { isAutomationRunSource } from './automation-run-source';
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
} from '../canopy-runtime/core-chat-command-adapter';
import { getChatStateCommandPort } from '../ipc/chat-state';
import type { CreationModelSelection } from './creation-model';
import type { RemoteCreateTabSeed } from '../remote-control/host/remote-chat-create';

/**
 * Orchestrator chats keep their own runtime: only these seed settings apply.
 * An automation's own chat (CAN-5380) also keeps the model, provider and
 * plugins its native quick prompt set; no Orchestrator chat takes an
 * interface mode.
 */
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

/**
 * Whether a seed's D11 settings are exactly a native grant's (CAN-5479): the
 * approvals, the plugins and, for an Orchestrator chat, the model. Anything
 * else falls back to D11. A declared approval mode needs no grant, so a grant
 * that covers approvals alone grants nothing.
 */
function seedIsGranted(
  seed: PipelineNewChatSeed,
  grant: PipelineNativeGrantSeed,
  projectChat: boolean,
): boolean {
  // `grant` is the seed the send step found covered by the stored grant
  // (`grantedSeed`, whose `sameNativeGrantAuthority` is the authority
  // check). Here it must carry something besides an approval mode.
  return (
    (grant.pluginSelections !== undefined ||
      (!projectChat && grant.model !== undefined)) &&
    seed.approvalMode === grant.approvalMode &&
    isDeepStrictEqual(seed.pluginSelections, grant.pluginSelections) &&
    (projectChat || seed.model === grant.model)
  );
}

/** A seed's set fields: one present but undefined neither forces a new chat nor clears a default. */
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

/**
 * CAN-9023: with the Bots experiment on, a Task the Orchestrator creates for
 * itself (`bots.create_task` for the Orchestrator, from one of its own chats)
 * opens as a new chat tab beside its Primary instead, as a quick prompt and a
 * Slack thread do. Another Bot's or a project agent's creation, a workflow
 * run, a task chat, Bots off and a Primary not yet named keep today's path.
 *
 * The one place the route is decided, and only for a caller that opted in
 * with `ownTaskPrimaryTab`: the canonical agent action
 * (`app-advisor/runtime.ts`). Every other caller keeps a registered Work
 * Entry: the legacy `advisor-chat.*` adapter and the pipeline debug chat,
 * whose `{ workEntryId, chatId }` result later sends and chats address, and
 * the project-chat adapter, the project and pipeline ports, which never
 * create an Orchestrator Task for the Orchestrator.
 */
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

/** Create without navigation; initial input uses the canonical trusted send path. */
export async function dispatchAgentChatCreation(
  action: ChatCreationAction,
  context: AgentChatSendContext,
): Promise<CreatedTaskChatReceipt> {
  try {
    // Its title and first message carry the creator's content (CAN-10777).
    await noteSenderContentShared(context.caller);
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
    // BOTS-21: a Bot monitors the project task it created. The task is
    // committed already, so monitoring never fails the creation.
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
    // Refused before anything was created.
    if (error instanceof ContentLineageUnavailableError)
      throw new AgentChatSendError('policy_blocked', error.message, error);
    logMainProcessWarn('[agent-create] Creation failed unexpectedly:', error);
    // Entry, chat and send are separate durable commits. Do not suggest retrying
    // a send whose acknowledgement may have been lost.
    throw new AgentChatSendError(
      'target_not_ready',
      'Creation or initial input could not be confirmed. Discover the task and chat before retrying; do not resend a possibly accepted input.',
    );
  }
}

/**
 * Why an agent-originated run can't choose plugins for a new chat, naming
 * the agent's chat and how a person makes the run theirs (CAN-7228).
 */
async function agentPluginRefusal(
  agentOrigin: AgentSenderRuntimeSource,
  source: PipelineSenderSource,
): Promise<string> {
  // The run acts for one agent; another may have written the workflow since,
  // so the message names whom the run acts for, not who wrote last.
  const chat = await agentOriginChatLabel(agentOrigin);
  const agent = chat ? `the agent in ${chat}` : 'an agent';
  const scheduled = isAutomationRunSource(source);
  // Only a saved workflow of this computer's can be taken over by a save; a
  // project file or a share can't, so its schedule is added again instead.
  const { isLocalUserPipeline } =
    await import('../pipelines/pipeline-owner-policy');
  const savable =
    source.kind !== 'automation' && isLocalUserPipeline(source.pipelineId);
  const because = `Couldn't choose plugins for the new chat because this run acts for ${agent}`;
  if (scheduled)
    return savable
      ? `${because}, as an agent wrote this workflow or its schedule. To make its runs yours, edit the workflow's steps and save them.`
      : `${because}, as an agent wrote this schedule. To make its runs yours, remove the schedule and add it again yourself.`;
  return savable
    ? `${because}, as an agent wrote this workflow or started this run. To make it yours, edit the workflow's steps, save them and run it yourself.`
    : `${because}, as an agent started this run. To choose plugins, run the workflow yourself.`;
}

/** CAN-5727: the sign-in a creation seed's billing dead end names, if any. */
function seedSignInProvider(
  seed: object,
): 'claude' | 'codex' | 'either' | undefined {
  const provider: unknown = Reflect.get(seed, 'signInProvider');
  return provider === 'claude' || provider === 'codex' || provider === 'either'
    ? provider
    : undefined;
}

/** CAN-5727: notes a confirmed credits dead end for a workflow's new chat. */
async function noteDefaultLaneCreditsRefusal(
  projectId: string,
  userMessageId: string,
  signInProvider: 'claude' | 'codex' | 'either' | undefined,
): Promise<void> {
  const [{ confirmDefaultLaneCreditsRefusal }, { noteSendCreditsRefusal }] =
    await Promise.all([
      import('../lib/default-model-lane-resolver'),
      import('../lib/send-billing-refusal'),
    ]);
  const credits = await confirmDefaultLaneCreditsRefusal(
    projectId,
    signInProvider,
  ).catch(() => undefined);
  if (credits !== undefined) noteSendCreditsRefusal(userMessageId, credits);
}

/**
 * The seed of a new chat that names no model: the destination's default.
 *
 * A creation that sends its first message shows nobody the model before the
 * message is sent (an agent's or a workflow step's new chat). It never moves
 * from a saved local (Ollama) default to a hosted model: it is refused as a
 * creation with no dispatchable model is. A creation without a message waits
 * for a person, who sees the model in the composer.
 */
async function resolveDefaultCreationSeed(
  projectId: string,
  scope: 'chat' | 'worktree',
  unattended: boolean,
  sendsFirstMessage: boolean,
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
    });
    if (!('noDispatchableModel' in seed)) keepSavedLocalDefault?.(seed.model);
    return seed;
  } catch (error) {
    if (!(error instanceof lanes.NoDispatchableModelError)) throw error;
    return { noDispatchableModel: error.missing };
  }
}

/**
 * BOTS-21: the Bot behind a trusted creation caller, or undefined. A Bot's own
 * chat is checked to be a Bot project before this runs; a run counts only when
 * a Bot's agent started it (its revalidated agent origin).
 */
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
  /** CAN-9023: the Orchestrator's own Task opens as a Primary scope tab. */
  ownTab = false,
): Promise<CreatedTaskChatReceipt> {
  const parsed = parseChatCreationAction(input);
  if (!parsed.ok)
    throw new AgentChatSendError('validation_failed', parsed.message);
  const action = parsed.action;
  const trusted = context.caller;
  // A creation's settings are its seed; a turn override is for existing chats.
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
  // CAN-4551: a converted automation's send step starts its chat as the
  // automation's own send would, apart from the Agent route (the step
  // resolves its own model).
  const unattended =
    trusted.kind === 'pipeline' && isAutomationRunSource(trusted.source);
  const automationRun = unattended && !agentOriginated;
  const projectAction =
    action.type === 'projects.create_task' ||
    action.type === 'projects.create_task_chat';
  // CAN-9022: trusted, an automation run's own tab in the Primary scope. A
  // run acting for an agent keeps creating its Task.
  if (context.primaryScopeTab === true && !automationRun)
    throw new AgentChatSendError(
      'unsupported_action',
      'Only an automation run creates a chat in the Primary scope.',
    );
  // CAN-9023: or the Orchestrator's own Task, decided by the caller of
  // `create` from the trusted sender, never from the action.
  const ownPrimaryTab =
    ownTab &&
    trusted.kind === 'app_advisor' &&
    action.type === 'bots.create_task';
  const primaryScopeTab = context.primaryScopeTab === true || ownPrimaryTab;
  const ownTabTitle =
    ownPrimaryTab && action.type === 'bots.create_task'
      ? action.title?.trim() || undefined
      : undefined;
  // CAN-5479: a converted agent automation's run keeps what its native
  // action set, which its send step verified, while the seed is exactly it.
  const nativeGrant =
    trusted.kind === 'pipeline' &&
    agentOriginated &&
    isAutomationRunSource(trusted.source) &&
    newChatSeed !== undefined &&
    context.nativeGrant !== undefined &&
    seedIsGranted(newChatSeed, context.nativeGrant, projectAction)
      ? context.nativeGrant
      : undefined;
  // The step's approval mode is the new chat's in an agent-originated run
  // too: the agent that wrote or started the run doesn't bound it.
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
  // D11: before any effect, the run's agent must still be current, keep the
  // run's owner and, for an Orchestrator target, have its access, as a send's.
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
  // The harness is a property of a named model: the project default's
  // harness options are not known until the seed resolves.
  if (actionHarness !== undefined && actionModel === undefined)
    throw new AgentChatSendError(
      'validation_failed',
      'executionHarness needs model: name the model from models.list it applies to.',
    );
  // A seed's model gets the same checks as an explicit one.
  const requestedModel = actionModel ?? newChatSeed?.model;
  // A code task's ID is its new worktree's, known once that is created.
  let taskId = ownPrimaryTab
    ? BOT_PRIMARY_SCOPE_ID
    : 'taskId' in action
      ? action.taskId
      : trusted.kind === 'pipeline' && context.plannedTaskId !== undefined
        ? context.plannedTaskId
        : randomUUID();
  // D11 for a new chat: an agent-originated seed may set the model, plan mode,
  // interface and approval mode, but never plugins; a native grant keeps the
  // plugins the automation's native action set (CAN-5479).
  // Checked before the Orchestrator seed rule, so a refused plugin choice
  // says how to make the run the person's (CAN-7228).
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
  let workspaceKind: 'single-repo' | 'multi-repo' = 'single-repo';
  const createTaskAction =
    action.type === 'projects.create_task' ? action : undefined;
  // BOTS-21: a project task a Bot creates records that Bot, taken from the
  // trusted caller (its own chat, or the agent that started the run), never
  // from the action.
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
  // A created task's title names the task; a task chat's names the chat.
  const chatTitle =
    action.type === 'projects.create_task_chat'
      ? action.title?.trim() || undefined
      : undefined;
  if (projectAction) {
    const project = await requireAuthorizedProject(action.projectId, caller);
    codeTask = createTaskAction !== undefined && project.type !== 'cowork';
    // Only a root project agent creates a code task: a pipeline has its own
    // create-worktree step, and App Advisor's legacy standalone-chat creation
    // is Cowork-only. A Bot starts code work with worktree.create, which
    // records it as the creator and monitors the work (CAN-8697).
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
    // Checked against the target before any scaffold, entry, tab or input.
    if (requestedModel !== undefined) {
      const { resolveCreationModelSelection } =
        await import('./creation-model');
      selection = await resolveCreationModelSelection(
        requestedModel,
        { projectId, taskId },
        {
          ...(unattended ? { approvalCompatibleDefault: true } : {}),
          // A first message is sent before anybody sees the model an Agent
          // that inherits the default was pinned to.
          ...(action.initialMessage !== undefined
            ? { keepSavedLocalDefault: true }
            : {}),
          ...(actionHarness === undefined
            ? {}
            : { executionHarness: actionHarness }),
        },
      );
      // The pin after creation needs a provider for the harness; refuse
      // here, before any scaffold, rather than after the tab exists.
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
    // Renderer project selection awaits this scaffold through standaloneChat.init.
    // Agent creation bypasses selection, but the first turn needs the same cwd.
    if (project.type === 'cowork') {
      await assertCoworkWorkspaceRootPresent(projectId);
      await ensureCoworkHomeScaffold(projectId);
    }
  } else {
    const bot = await requireReadyBotForAgent(action.botId, caller);
    projectId = bot.projectId;
    if (primaryScopeTab) {
      // CAN-9022: an automation's own tab beside the Orchestrator's Primary,
      // admitted by the same scope check as + and Cmd/Ctrl+T. CAN-9023: or
      // the Orchestrator's own new Task, opened there instead.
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
  /** The harness the replayed chat already holds, to re-apply a missed pin. */
  let replayedHarness: string | undefined;
  // A host-step replay finds the chat it already created.
  const fixedTabId = context.fixedIds?.tabId;
  if (!taskCreated && fixedTabId) {
    // CAN-10128: every chat read here follows the dispatcher's route.
    const { targets } = await readTaskChatTargets(projectId, taskId);
    const replayed = targets.find(({ chatId: id }) => id === fixedTabId);
    if (replayed) {
      // A replay sends only where a fresh choice could: never into an
      // archived or stale chat.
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
  // An explicit model or any seed setting always gets a new chat: an empty
  // tab's stored model is not its effective selection (mode, plugins, an
  // older route base). So does `newChat`, and an automation run's starter
  // replacement: the starter may hold a person's remembered billing choice,
  // which the native send never took.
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
    // A first message into a reused tab runs on the tab's model before
    // anybody sees it. While the saved default is a local (Ollama) model, a
    // tab that only inherited the default may hold the hosted model the
    // default fell back to, so it is not reused: the new chat takes the
    // default seed below, which refuses rather than send on a hosted model.
    const { holdsInheritedHostedModel, isSavedDefaultModelLocal } =
      await import('../lib/saved-local-default');
    const skipsInheritedHostedTabs =
      projectAction &&
      action.initialMessage !== undefined &&
      (await isSavedDefaultModelLocal(codeProject ? 'worktree' : 'chat'));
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
  // CAN-5379: an automation's own worktree may already hold the renderer's
  // blank starter. A seed still needs its own chat, so the starter is replaced
  // in the same commit and the task keeps one chat, as the native send did.
  let starterTabId: string | undefined;
  if (
    chatCreated &&
    !replayedTab &&
    !taskCreated &&
    replacesStarter &&
    !primaryScopeTab
  ) {
    const { isReusableEmptyChat } = await import('../services/chat-service');
    // The task's only tab, file tabs counted, is a blank starter chat.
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
  // CAN-10290: a Bot's own cowork task with a first message waits at the
  // Bot's work limit instead of being refused; its message is then held.
  const botHold: BotStartHold | undefined =
    createdBy !== undefined &&
    trusted.kind === 'app_advisor' &&
    action.initialMessage !== undefined &&
    !projectCreation?.watchers?.length
      ? { projectId, taskId, held: false }
      : undefined;
  // Main-owned chat commands on the task, under the creation's own client
  // identity: the tab creation, a starter replacement and the harness pin.
  const dispatchCreationCommand = async (
    commandId: string,
    command: ChatCommand,
    guardCommit = true,
  ): ReturnType<typeof dispatchTrustedChatCommand> => {
    const port = getChatStateCommandPort();
    if (!port)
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
            ...createChatCommandDispatchOptions(
              port,
              getActiveDesktopRuntime(),
              {
                principalId: 'local-desktop-user',
                clientInstanceId: 'agent-chat-creation',
                authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
                interfaceKind: 'mcp',
                grants: ['core.chat.write'],
              },
            ),
            executionOptions: {
              preserveActiveTab: true,
              ...(guardCommit && context.beforeCommit
                ? { beforeCommit: context.beforeCommit }
                : {}),
              ...(botAdmission || primaryScopeTab
                ? {
                    // The Primary scope is re-checked as the tab commits:
                    // Bots turned off or the Primary gone refuses it.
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
  // A named harness is pinned on an unstarted tab through the same
  // main-owned transition the pickers use, before its first message captures
  // the harness; the create-tab seed cannot carry it.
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
        // A named harness seeds the tab with that harness's provider, so the
        // pin after creation keeps the provider and the settings seeded here.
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
              unattended ? { approvalCompatibleDefault: true } : undefined,
            )
          : await resolveDefaultCreationSeed(
              projectId,
              codeProject ? 'worktree' : 'chat',
              unattended,
              action.initialMessage !== undefined,
            );
        if ('noDispatchableModel' in defaults) {
          // CAN-5727: a workflow send's new chat refused because its AI
          // Credits ran out is noted under the message it would have sent,
          // as the send preflight notes it, so the step reads it back.
          const userMessageId = context.fixedIds?.userMessageId;
          if (
            userMessageId !== undefined &&
            defaults.noDispatchableModel === 'billing-lane'
          )
            await noteDefaultLaneCreditsRefusal(
              projectId,
              userMessageId,
              seedSignInProvider(defaults),
            );
          throw new AgentChatSendError(
            'target_not_ready',
            'No model is available for a new chat.',
          );
        }
        // The provider follows the resolved model; a seed cannot split them.
        if (
          newChatSeed?.providerType !== undefined &&
          newChatSeed.providerType !== defaults.providerType
        )
          throw new AgentChatSendError(
            'validation_failed',
            'A new chat’s provider must match its model.',
          );
        // The checked selection, not the seed's raw id, is the stored model.
        const { model: _seedModel, ...seedSettings } = newChatSeed ?? {};
        void _seedModel;
        // The remembered interactive billing choice is for a person's new
        // chat; an automation's native send never applied it.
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
          // A partial seed config patches the defaults, as a send's does.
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
          // Checked against the model the new chat stores, before any write.
          const { assertCreationThinkingLevel } =
            await import('./creation-model');
          await assertCreationThinkingLevel(
            thinkingLevel,
            requestedModel ?? seed.model,
            { projectId, taskId },
            seed,
            selection?.executionHarness,
          );
          // An empty Persistent chat must keep the model we just checked
          // even if the destination default changes before the first send.
          if (thinkingLevel === 'persistent') delete seed.defaultStampModel;
          seed = {
            ...seed,
            modelConfig: mergeAgentModelConfig(seed.modelConfig, {
              thinkingLevel,
            }),
          };
        }
        // A code task's worktree must exist before its first message is
        // admitted against the new worktree's root, as chat.create did.
        if (codeTask && createTaskAction) {
          if (action.initialMessage !== undefined)
            await context.startPrecheck?.(projectId);
          // CAN-5830 D9: an agent creates a worktree only while a person can
          // see the calling chat's work, as chat.create's new worktree did.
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
          taskId = await createAgentTaskWorktree({
            projectId,
            workspaceKind,
            branchName: createTaskAction.branchName,
            baseBranch: createTaskAction.baseBranch,
            baseTaskId: createTaskAction.baseTaskId,
            ...(createdBy ? { createdBy } : {}),
          });
          // A worktree has no title of its own; the founding chat carries it.
          const title = createTaskAction.title?.trim();
          if (title) seed = { ...seed, title };
        }
        // A declared approval mode resolves as an automation's native send
        // did, with no agent admission (CAN-5479), whoever wrote or started
        // the run.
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
          // A root agent's own creation starts within its approvals.
          seed = {
            ...seed,
            approvalMode: started.approvalMode,
            ...(started.selectedRepoId
              ? { selectedRepoId: started.selectedRepoId }
              : {}),
          };
        } else if (trusted.kind === 'app_advisor' && source && !granted) {
          // A chat a Bot's own turn starts never begins on Full access while
          // that Bot, or a Bot that started its turn, is below Autopilot:
          // Full access there would lift the Bot's limit without the person
          // choosing it (CAN-10431). The person can still switch it.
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
        // A pipeline's own bot settings; never project defaults.
        seed = { ...newChatSeed };
      }
      // CAN-9023: the Task's title names the tab that replaces it.
      if (ownTabTitle !== undefined) seed = { ...seed, title: ownTabTitle };
      // Advisor resolves its own defaults at its first send, just like
      // advisor-chat.create_entry. Do not stamp project defaults on bots.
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
              // CAN-10092: the Bot's work limit refuses with its own sentence.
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
      // A created task's founding tab shares its id; the pipeline host journal relies on this (host-create-entry.ts).
      const tabId =
        taskCreated && !codeTask ? taskId : (fixedTabId ?? randomUUID());
      const createTab = { type: 'chat.create_tab' as const, tabId, ...seed };
      const dispatchCommand = dispatchCreationCommand;
      if (starterTabId !== undefined) {
        // Refused when the starter is no longer blank, and only creates the
        // replacement in place of the task's last tab: either way the chat
        // is then created beside the others.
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
        )
          chatId = tabId;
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
      }
      // A refused creation has no chat ID to pin or remove.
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
          // The tab exists but never started: discard it, and the entry this
          // creation allocated, so a retry does not leave a duplicate behind.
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
    // A replay that was interrupted between creating the tab and pinning it
    // finds the tab on the model's own harness; apply the pin it missed.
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
    // Readback of an explicit selection: the stored model and any Agent.
    const selected = selection ?? {};
    if (botHold?.held && action.initialMessage !== undefined && source) {
      // CAN-10290: held durably before the receipt, then sent in order.
      const { BOT_HELD_START_MESSAGE, holdBotSend } =
        await import('../bots/bot-work-limit');
      const botModeOrigins = await sendingTurnBotModeOrigins(source);
      // Checked before the hold is written: a written hold always returns.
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
            // A pipeline's, or a new worktree's, first message waits for setup.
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
      try {
        const accepted = await runResolvedBotEffect(
          effectTarget,
          botAdmission,
          () =>
            dispatchAgentChatSend(
              sendAction,
              // A root agent's worktree in its own project is admitted as a
              // started chat, against its carried root; one elsewhere takes
              // the ordinary send admission, which its start admission
              // matched. A pipeline step carries no agent admission.
              // CAN-10290 R13: a Bot's first message into its own held
              // task is held, and the receipt says so.
              codeTask && source?.projectId === projectId
                ? { ...context, startedChat: true, acceptsHeld: true }
                : { ...context, acceptsHeld: true },
            ),
        );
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
        // Typed send refusals precede acceptance. An unconfirmed provider or
        // transport failure may have accepted the input: retain partial state.
        ambiguousInput =
          !(error instanceof AgentChatSendError) &&
          !(error instanceof ChatSendCommitRefusedError);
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
    // Discards the unstarted tab and the entry this creation allocated, under
    // one scope deletion, so a retry does not leave a duplicate behind.
    const rollBackUnstartedCreation = async (): Promise<void> => {
      const service = getChatStateService();
      const scope = { projectId, worktreeId: taskId };
      await service.runWithScopeDeletion(scope, async () => {
        if (chatCreated && !replayedTab && chatId)
          await service.rollbackUnstartedCoworkTab(scope, chatId, [], true);
        if (allocatedEntryCreatedAt !== undefined)
          await removeUnstartedWorkEntry(
            projectId,
            taskId,
            allocatedEntryCreatedAt,
          );
      });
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
    if (allocatedEntry && !ambiguousInput) {
      // The available removal API only edits the registry, not chat storage.
      // Keep even our empty founding tab: safely removing an entry AND its tab
      // needs an existing conditional deletion boundary, not a hand-rolled one.
      // Unreadable state is never proof that an entry has no chat.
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
