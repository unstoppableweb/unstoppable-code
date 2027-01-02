import { AsyncLocalStorage } from 'node:async_hooks';
import { basename, join, win32 } from 'node:path';
import {
  canopyInvalidArgumentError,
  CanopyOperationError,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { PATH_START } from '@canopy/core-runtime/node/chat/stored-attachments';
import { WORKFLOW_ATTACHMENT_NAME } from '@canopy/core-runtime/node/workflow/attachment-blobs';
import { WorkflowSealedStorageError } from '@canopy/core-runtime/node/workflow/sealed-records';
import {
  CORE_CHAT_SCOPE_GRANTS,
  CoreChatTurnLaunchIntentSchema,
  type CanopyInstructionParams,
  type CoreChatTurnLaunchIntent,
} from '@canopy/protocol/canopy-core';
import {
  isLegacyWorkflowArchiveScopeId,
  isReadableLegacyWorkflowArchiveScopeId,
  isWorkflowAssistantScopeId,
  PIPELINE_EDITOR_PROJECT_ID,
  WORKFLOW_ASSISTANT_HOME_ROOT_ID_PREFIX,
  WORKFLOW_ASSISTANT_HOMES_DIR_NAME,
} from '@canopy/protocol/chat-targets';
import {
  daemonProviderOfModel,
  daemonRunsHarness,
  isDaemonProviderHarness,
  providerRunsAssistantChats,
} from './agent-provider-turn-harness';
import { isAgentModelId, nativeModelHarness } from './chat-turn-agents';
import { isOllamaTurn } from './chat-turn-provider';

export interface WorkflowScopeKey {
  readonly projectId: string;
  readonly worktreeId: string;
}

export function namesWorkflowScope({
  projectId,
  worktreeId,
}: WorkflowScopeKey): boolean {
  return (
    projectId.toLowerCase() === PIPELINE_EDITOR_PROJECT_ID ||
    [worktreeId, worktreeId.toLowerCase()].some(
      (id) =>
        isWorkflowAssistantScopeId(id) || isLegacyWorkflowArchiveScopeId(id),
    )
  );
}

export function workflowScopeKind({
  projectId,
  worktreeId,
}: WorkflowScopeKey): 'assistant' | 'archive' | null {
  if (projectId !== PIPELINE_EDITOR_PROJECT_ID) return null;
  if (isWorkflowAssistantScopeId(worktreeId)) return 'assistant';
  return isReadableLegacyWorkflowArchiveScopeId(worktreeId) ? 'archive' : null;
}

export function isWorkflowAssistantProject(projectId: string): boolean {
  return projectId === PIPELINE_EDITOR_PROJECT_ID;
}

export const checksRulesInFullAccess = isWorkflowAssistantProject;

export interface WorkflowChatPicks {
  readonly model?: string | null;
  readonly providerType?: string | null;
  readonly executionHarness?: string | undefined;
}

function runsWorkflowTurn(provider: string): boolean {
  return (
    daemonRunsHarness(provider) &&
    (!isDaemonProviderHarness(provider) || providerRunsAssistantChats(provider))
  );
}

type NamedPicks = Pick<CoreChatTurnLaunchIntent, 'model' | 'harness'>;

const workflowPicksOf = (
  tab: WorkflowChatPicks,
  intent: NamedPicks | undefined,
): WorkflowChatPicks => ({
  providerType: tab.providerType,
  model: intent?.model.selectedModelId ?? tab.model,
  executionHarness:
    tab.executionHarness ?? intent?.harness?.executionHarness ?? undefined,
});

interface WorkflowAgent {
  readonly providerType: string;
  readonly executionHarness?: 'claude' | 'codex';
}

const agentHarness = (value: unknown): 'claude' | 'codex' | undefined =>
  value === 'claude' || value === 'codex' ? value : undefined;

const differs = (named: unknown, saved: unknown): boolean =>
  named != null && saved != null && named !== saved;

const providerOfModel = (model: string | undefined): string | undefined => {
  if (!model) return undefined;
  return isOllamaTurn({ model }) ? 'ollama' : nativeModelHarness(model);
};

export function assistantRunsChoice(
  model: string,
  provider: string | undefined,
  chat: WorkflowChatPicks = {},
): boolean {
  const ollama = isOllamaTurn({ model });
  const saved = chat.providerType ?? undefined;
  return (
    [provider ?? saved, daemonProviderOfModel(model)].every(
      (each) =>
        each === undefined || each === 'ollama' || runsWorkflowTurn(each),
    ) &&
    ((!ollama && saved !== 'ollama') ||
      agentHarness(chat.executionHarness) !== undefined) &&
    (provider !== undefined ||
      saved === undefined ||
      isAgentModelId(model) ||
      (saved === 'ollama') === ollama)
  );
}

export const namesOtherWorkflowAgent = (
  chat: WorkflowChatPicks,
  { model, harness }: NamedPicks,
): boolean =>
  differs(
    harness?.providerType ??
      providerOfModel(model.selectedModelId?.trim() || undefined),
    chat.providerType,
  ) || differs(harness?.executionHarness, chat.executionHarness);

export function onChatsWorkflowAgent(
  intent: CoreChatTurnLaunchIntent,
  chat: WorkflowChatPicks & { readonly modelConfig?: object | undefined },
): CoreChatTurnLaunchIntent {
  const { defaultRoute: _route, ...kept } = intent;
  void _route;
  const saved = (field: string): unknown =>
    own(chat.modelConfig, field) ?? null;
  const onAgent = (model: object): object => ({
    ...kept,
    model: {
      selectedModelId: chat.model ?? null,
      thinkingLevel: null,
      speed: null,
      contextWindow: null,
      ...model,
    },
    harness: { providerType: null, executionHarness: null },
  });
  const named = CoreChatTurnLaunchIntentSchema.safeParse(
    onAgent({
      thinkingLevel: saved('thinkingLevel'),
      speed: saved('speed'),
      contextWindow: saved('contextWindow'),
    }),
  );
  return named.success
    ? named.data
    : CoreChatTurnLaunchIntentSchema.parse(onAgent({}));
}

export async function unsavedWorkflowAgent(
  chat: WorkflowChatPicks,
  intent: NamedPicks | undefined,
  preferredHarness?: (model: string) => Promise<unknown>,
): Promise<WorkflowAgent | undefined> {
  const { model, executionHarness } = workflowPicksOf(chat, intent);
  const named = model?.trim();
  if (!named) return undefined;
  const providerType =
    chat.providerType ??
    intent?.harness?.providerType ??
    providerOfModel(named);
  if (providerType === 'ollama') {
    if (chat.providerType === 'ollama' && chat.executionHarness)
      return undefined;
    const harness = agentHarness(
      executionHarness ??
        (await preferredHarness?.(named).catch(() => undefined)),
    );
    return harness && { providerType, executionHarness: harness };
  }
  return chat.providerType == null &&
    providerType !== undefined &&
    runsWorkflowTurn(providerType)
    ? { providerType }
    : undefined;
}

type MessageFiles = NonNullable<
  CanopyInstructionParams<'core.chat.message.send'>['hostAttachments']
>;

export function assertWorkflowMessageFiles(files: MessageFiles): void {
  const {
    attachmentPaths = [],
    attachmentPromptContexts = [],
    fileReferences = [],
  } = files;
  const named = [
    ...attachmentPaths,
    ...attachmentPromptContexts.map(({ attachmentPath }) => attachmentPath),
  ].every((name) => WORKFLOW_ATTACHMENT_NAME.test(name));
  const portable = fileReferences.every(
    ({ displayPath, absolutePath }) =>
      !PATH_START.test(displayPath) && !PATH_START.test(absolutePath),
  );
  if (!named || !portable)
    throw canopyInvalidArgumentError(
      "A workflow assistant's files are named, never located.",
    );
}

export function workflowAttachmentNames(
  paths: readonly string[] | undefined,
): string[] {
  return (paths ?? [])
    .map((path) => basename(win32.basename(path)))
    .filter((name) => WORKFLOW_ATTACHMENT_NAME.test(name));
}

const fileName = (path: string): string => basename(win32.basename(path));

export function namedWorkflowFiles(files: MessageFiles): MessageFiles {
  return {
    ...files,
    ...(files.attachmentPaths && {
      attachmentPaths: files.attachmentPaths.map(fileName),
    }),
    ...(files.attachmentPromptContexts && {
      attachmentPromptContexts: files.attachmentPromptContexts.map(
        (context) => ({
          ...context,
          attachmentPath: fileName(context.attachmentPath),
        }),
      ),
    }),
  };
}

export function mayOpenWorkflowScope(
  scope: WorkflowScopeKey,
  grants: unknown,
): boolean {
  return (
    workflowScopeKind(scope) !== null &&
    Array.isArray(grants) &&
    grants.includes(CORE_CHAT_SCOPE_GRANTS.host)
  );
}

function denied(verb: 'read' | 'managed'): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: `Workflow assistant chats are not ${verb} here.`,
    retry: { kind: 'never' },
  });
}

const openScopes = new AsyncLocalStorage<readonly WorkflowScopeKey[]>();

export function workflowScopeOpen(scope: WorkflowScopeKey): boolean {
  return (
    workflowScopeKind(scope) !== null &&
    openScopes
      .getStore()
      ?.some(
        ({ projectId, worktreeId }) =>
          projectId === scope.projectId && worktreeId === scope.worktreeId,
      ) === true
  );
}

export function assertWorkflowScopeOpen(
  scope: WorkflowScopeKey,
  verb: 'read' | 'managed',
): void {
  if (namesWorkflowScope(scope) && !workflowScopeOpen(scope))
    throw denied(verb);
}

export function assertWorkflowTurnsOpen(scope: WorkflowScopeKey): void {
  assertWorkflowScopeOpen(scope, 'managed');
  if (workflowScopeKind(scope) === 'archive') throw denied('managed');
}

export function workflowTurnRoot(
  canonicalDataRoot: string,
  scope: WorkflowScopeKey,
  rootId: string,
): string | null {
  return workflowScopeKind(scope) === 'assistant' &&
    workflowScopeOpen(scope) &&
    rootId === `${WORKFLOW_ASSISTANT_HOME_ROOT_ID_PREFIX}${scope.worktreeId}`
    ? join(
        canonicalDataRoot,
        WORKFLOW_ASSISTANT_HOMES_DIR_NAME,
        scope.worktreeId,
      )
    : null;
}

export function runWorkflowScopeHostWork<T>(
  scopes: readonly WorkflowScopeKey[],
  run: () => T,
): T {
  return openScopes.run(scopes, run);
}

export function sealedStorageRefusal(
  error: unknown,
): CanopyOperationError | undefined {
  let current = error;
  for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
    if (current instanceof WorkflowSealedStorageError) {
      const missing = current.code === 'secure_storage_unavailable';
      return new CanopyOperationError(
        {
          kind: missing ? 'unavailable' : 'failed_precondition',
          message: missing
            ? "The keys for this workflow assistant's chats are not available yet."
            : "This workflow assistant's chats could not be opened.",
          details: { reason: current.code },
          retry: missing
            ? { kind: 'same_request', delayMs: 1_000 }
            : { kind: 'never' },
        },
        error,
      );
    }
    current =
      current instanceof CanopyOperationError
        ? current.runtimeCause
        : Reflect.get(current, 'cause');
  }
  return undefined;
}

const own = (value: unknown, key: string): unknown =>
  typeof value === 'object' &&
  value !== null &&
  Object.prototype.hasOwnProperty.call(value, key)
    ? Reflect.get(value, key)
    : undefined;

function scopeOf(params: unknown): WorkflowScopeKey | undefined {
  const holder =
    own(params, 'scope') ?? own(own(params, 'attempt'), 'scope') ?? params;
  const projectId = own(holder, 'workspaceId') ?? own(holder, 'projectId');
  const worktreeId = own(holder, 'worktreeId');
  return typeof projectId === 'string' && typeof worktreeId === 'string'
    ? { projectId, worktreeId }
    : undefined;
}

type ModuleHandler = (
  params: unknown,
  context: CanopyHandlerContext,
) => unknown;

export function serveWorkflowScopes(
  module: RuntimeModule,
  verb: 'read' | 'managed',
): RuntimeModule {
  const wrap = (handlers: object): Record<string, ModuleHandler> =>
    Object.fromEntries(
      Object.entries(handlers).map(([name, handler]: [string, unknown]) => [
        name,
        async (
          params: unknown,
          context: CanopyHandlerContext,
        ): Promise<unknown> => {
          const run = (): unknown =>
            (handler as ModuleHandler)(params, context);
          const scope = scopeOf(params);
          if (!scope || workflowScopeKind(scope) === null) return run();
          if (!mayOpenWorkflowScope(scope, context.caller.grants))
            throw denied(verb);
          try {
            return await openScopes.run([scope], run);
          } catch (error) {
            throw sealedStorageRefusal(error) ?? error;
          }
        },
      ]),
    );
  return {
    ...module,
    handlers: {
      ...module.handlers,
      queries: wrap(module.handlers.queries),
      instructions: wrap(module.handlers.instructions),
    },
  };
}
