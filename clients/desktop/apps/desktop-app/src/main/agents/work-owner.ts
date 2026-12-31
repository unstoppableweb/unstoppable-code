import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import type { AuthorizationFactsReadOptions } from '../canopy-runtime/daemon-chat-authorization-facts-route';
import {
  parseWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  type AiCreditsScopeRequest,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { getWorkspaceContextService } from '../lib/workspace-context-service';
import { validateWorktreeChatScope } from '../lib/validation';
import { organizationProjectsAvailable } from '../local-only/hosted-features';
import {
  isWorkflowChatScope,
  workflowScopePinnedOwner,
} from '../pipeline-editor/workflow-scope-access';

const PERSONAL_WORK_OWNER: WorkOwner = { kind: 'personal' };

export function resolveEnforcementOwner(
  owner: WorkOwner | undefined,
): WorkOwner | undefined {
  return organizationProjectsAvailable() ? owner : undefined;
}

export function shouldRecordUnknownEnforcementOwner(
  owner: WorkOwner | undefined,
): boolean {
  if (owner !== undefined) return false;
  return organizationProjectsAvailable();
}

export interface WorkOwnerTarget {
  projectId?: string;
  worktreeId?: string;
}

export async function resolveWorkOwner(
  target: WorkOwnerTarget,
  capturedContext: WorkspaceContext,
): Promise<WorkOwner> {
  let { projectId, worktreeId } = target;
  if (
    projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    projectId === CODE_REVIEW_CHAT_PROJECT_ID
  ) {
    if (!worktreeId) throw new Error('The chat worktree is not available.');
    const { resolveRegisteredChatWorktree } =
      await import('../lib/resolve-worktree');
    ({ projectId, worktreeId } = resolveRegisteredChatWorktree(
      projectId,
      worktreeId,
    ));
    validateWorktreeChatScope(projectId, worktreeId);
  }
  if (projectId === PIPELINE_EDITOR_PROJECT_ID && worktreeId) {
    if (isWorkflowChatScope(projectId, worktreeId)) {
      const pinned = await workflowScopePinnedOwner(worktreeId);
      if (!pinned)
        throw new Error('The workflow assistant scope has no pinned owner.');
      return pinned.kind === 'organization'
        ? { kind: 'organization', organizationId: pinned.organizationId }
        : PERSONAL_WORK_OWNER;
    }
  }
  if (projectId !== undefined && isBotProjectId(projectId))
    return capturedContext.kind === 'organization'
      ? {
          kind: 'organization',
          organizationId: capturedContext.organizationId,
        }
      : PERSONAL_WORK_OWNER;
  if (
    !projectId ||
    projectId === PIPELINE_EDITOR_PROJECT_ID ||
    (projectId === STANDALONE_CHAT_PROJECT_ID && !worktreeId)
  ) {
    return PERSONAL_WORK_OWNER;
  }
  const persisted =
    await import('../services/background-execution-context').then(
      ({ resolveBackgroundWorkspaceTarget }) =>
        resolveBackgroundWorkspaceTarget(projectId, worktreeId),
    );
  if (persisted.workspaceOwner.kind === 'organization') {
    return {
      kind: 'organization',
      organizationId: persisted.workspaceOwner.organizationId,
    };
  }
  if (
    capturedContext.kind !== 'organization' ||
    !persisted.linkedPersonalCandidate
  ) {
    return PERSONAL_WORK_OWNER;
  }
  const { resolveWorkspaceTarget } =
    await import('../services/workspace-target');
  const linked = await resolveWorkspaceTarget(projectId, {
    workspaceOwner: persisted.workspaceOwner,
    linkedPersonalCandidate: persisted.linkedPersonalCandidate,
    organizationId: capturedContext.organizationId,
  });
  return linked.linkedOrganizationIds.includes(capturedContext.organizationId)
    ? { kind: 'organization', organizationId: capturedContext.organizationId }
    : PERSONAL_WORK_OWNER;
}

export async function resolveRunWorkOwner(
  projectId: string,
  runOwner: WorkOwner,
): Promise<WorkOwner | undefined> {
  const owner = await resolveWorkOwnerOrOmit({ projectId }, runOwner);
  if (runOwner.kind !== 'organization') return owner;
  return owner?.kind === 'organization' &&
    owner.organizationId === runOwner.organizationId
    ? owner
    : undefined;
}

export const RUN_OWNER_NOT_BILLABLE =
  "This run's owner cannot be billed for the project.";

async function resolveWorkOwnerOrOmit(
  target: WorkOwnerTarget,
  capturedContext: WorkspaceContext,
): Promise<WorkOwner | undefined> {
  try {
    return await resolveWorkOwner(target, capturedContext);
  } catch {
    return undefined;
  }
}

async function captureNavigationContext(): Promise<WorkspaceContext> {
  const service = getWorkspaceContextService();
  await service.initialize();
  await service.whenIdle();
  return service.getState().context;
}

export async function resolveBackgroundWorkOwner(
  target: WorkOwnerTarget,
  executionContext: string | undefined,
): Promise<WorkOwner | undefined> {
  const context: WorkspaceContext | null =
    executionContext === undefined
      ? { kind: 'personal' }
      : parseWorkspaceContext(executionContext);
  if (!context) return undefined;
  return resolveWorkOwnerOrOmit(target, context);
}

export async function resolveInvocationWorkOwner(
  target: WorkOwnerTarget,
): Promise<WorkOwner | undefined> {
  if (target.projectId !== undefined && isBotProjectId(target.projectId))
    return PERSONAL_WORK_OWNER;
  const context = await snapshotNavigationContext();
  if (!context) return undefined;
  return resolveWorkOwnerOrOmit(target, context);
}

export interface WorkOwnerSession {
  projectId: string;
  worktreeId: string;
  chatId: string;
  executionContext?: string;
}

async function recordedBotContext(
  projectId: string,
  worktreeId: string,
  chatId: string,
  options?: AuthorizationFactsReadOptions,
): Promise<WorkspaceContext | null> {
  try {
    const { readChatAuthorizationFacts } =
      await import('../services/chat-authorization-facts');
    const recorded = (
      await readChatAuthorizationFacts(projectId, worktreeId, chatId, options)
    )?.executionContext;
    return recorded === undefined
      ? { kind: 'personal' }
      : parseWorkspaceContext(recorded);
  } catch {
    return null;
  }
}

function sessionCaptureKey(session: WorkOwnerSession): string {
  return JSON.stringify([
    session.projectId,
    session.worktreeId,
    session.chatId,
  ]);
}

interface SessionWorkOwnerCapture {
  readonly executionContext?: string;
  readonly owner: Promise<WorkOwner | undefined>;
}

const sessionCaptures = new Map<string, SessionWorkOwnerCapture>();

export function captureSessionWorkOwner(session: WorkOwnerSession): void {
  prepareSessionWorkOwner(session).commit();
}

export function prepareSessionWorkOwner(session: WorkOwnerSession): {
  owner: Promise<WorkOwner | undefined>;
  commit: () => boolean;
} {
  const key = sessionCaptureKey(session);
  const existing = sessionCaptures.get(key);
  const readsRecord =
    session.executionContext === undefined && isBotProjectId(session.projectId);
  if (
    existing &&
    !readsRecord &&
    (session.executionContext === undefined ||
      existing.executionContext === session.executionContext)
  ) {
    return {
      owner: existing.owner,
      commit: () => sessionCaptures.get(key) === existing,
    };
  }
  const target = {
    projectId: session.projectId,
    worktreeId: session.worktreeId,
  };
  const context = readsRecord
    ? recordedBotContext(session.projectId, session.worktreeId, session.chatId)
    : session.executionContext === undefined
      ? snapshotNavigationContext()
      : Promise.resolve(parseWorkspaceContext(session.executionContext));
  const candidate = {
    executionContext: session.executionContext,
    owner: context.then((capturedContext) =>
      capturedContext
        ? resolveWorkOwnerOrOmit(target, capturedContext)
        : undefined,
    ),
  };
  return {
    owner: candidate.owner,
    commit: () => {
      if (sessionCaptures.get(key) !== existing) return false;
      sessionCaptures.set(key, candidate);
      return true;
    },
  };
}

function snapshotNavigationContext(): Promise<WorkspaceContext | null> {
  try {
    return Promise.resolve(getWorkspaceContextService().getState().context);
  } catch {
    return captureNavigationContext().catch(() => null);
  }
}

export async function resolveSessionWorkOwner(
  session: WorkOwnerSession,
): Promise<WorkOwner | undefined> {
  const capture = sessionCaptures.get(sessionCaptureKey(session));
  if (!capture) return undefined;
  return capture.owner;
}

export async function peekSessionWorkOwner(
  session: WorkOwnerSession,
): Promise<WorkOwner | undefined> {
  return resolveSessionWorkOwner(session);
}

export async function resolveNavigationWorkOwner(): Promise<
  WorkOwner | undefined
> {
  const context = await snapshotNavigationContext();
  if (!context) return undefined;
  return context.kind === 'organization'
    ? { kind: 'organization', organizationId: context.organizationId }
    : PERSONAL_WORK_OWNER;
}

export async function resolveAiCreditsScopeOwner(
  scope: AiCreditsScopeRequest | undefined,
  options?: AuthorizationFactsReadOptions,
): Promise<WorkOwner | undefined> {
  if (!scope || scope.kind === 'navigation') {
    return resolveNavigationWorkOwner();
  }
  if (scope.projectId !== undefined && isBotProjectId(scope.projectId)) {
    if (!scope.chatId || !scope.worktreeId) return PERSONAL_WORK_OWNER;
    const recorded = await recordedBotContext(
      scope.projectId,
      scope.worktreeId,
      scope.chatId,
      options,
    );
    return recorded
      ? resolveWorkOwnerOrOmit({ projectId: scope.projectId }, recorded)
      : undefined;
  }
  if (scope.chatId && scope.worktreeId) {
    const captured = await peekSessionWorkOwner({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      chatId: scope.chatId,
    });
    if (captured) return captured;
  }
  const context = await snapshotNavigationContext();
  return context
    ? resolveWorkOwnerOrOmit(
        { projectId: scope.projectId, worktreeId: scope.worktreeId },
        context,
      )
    : undefined;
}
