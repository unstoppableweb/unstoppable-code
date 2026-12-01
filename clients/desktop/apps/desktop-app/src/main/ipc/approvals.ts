import { z } from 'zod';
import { resolveApprovalSecretInput } from '../approvals/pending-approvals';
import {
  IPC_CHANNELS,
  type ApprovalDismissRequest,
  type ApprovalMode,
  type ApprovalModeSetRequest,
  type ApprovalRequestEvent,
  type ApprovalResolvedDefaultRequest,
  type ApprovalRespondRequest,
  type ApprovalRuleAddRequest,
  type ApprovalRuleRemoveRequest,
  type ApprovalRulesListRequest,
  type ApprovalRulesListResponse,
} from '@canopy/desktop-shared/types';
import { registerIpcHandler } from './register';
import { validateId } from '../lib/validation';
import {
  pendingApprovalRequests,
  resolveApproval,
} from '../approvals/pending-approvals';
import {
  addWorkspaceApprovalRule,
  readWorkspaceApprovals,
  removeWorkspaceApprovalRule,
} from '../lib/approvals-persistence';
import {
  readPreferencesFile,
  updatePreferencesFile,
} from '../lib/preferences-store';
import {
  UNRESOLVABLE_TARGET_APPROVAL_MODE,
  readApprovalPreferencesForSurface,
  resolveApprovalMode,
  resolveApprovalProjectId,
  surfaceForChat,
} from '../lib/approval-mode-resolution';
import { readWorkspaceApprovalsManifest } from '../lib/workspace-approvals-manifest';
import { markGlobalApprovalRulesChanged } from '../approvals/rule-revisions';
import { isApprovalPromptDecision } from '../approvals/approval-decision-validation';
import { isApprovalMode } from '@canopy/desktop-shared/lib/approval-engine';
import {
  isRemoteBridgeSender,
  remoteBridgeCommitGuard,
} from '../remote-control/host/bridge-window';

type ApprovalModeSetter = (req: ApprovalModeSetRequest) => Promise<void>;

let approvalModeSetter: ApprovalModeSetter | null = null;

/**
 * Registers the session layer's handler for `approvalModeSet` requests. The
 * session/engine wiring that actually applies a mode change lands in a later
 * task; until a setter is registered the IPC handler no-ops (resolves)
 * instead of erroring.
 */
export function setApprovalModeSetter(fn: ApprovalModeSetter | null): void {
  approvalModeSetter = fn;
}

type ApprovalOwnerResolver = (sender: object) => object;

let approvalOwnerResolver: ApprovalOwnerResolver | null = null;

/**
 * Maps an IPC sender to the window whose approval prompts it may list and
 * answer. Remote control registers one so a paired computer's bridge acts as
 * the main window it mirrors; request and chat checks still apply.
 */
export function setApprovalOwnerResolver(
  fn: ApprovalOwnerResolver | null,
): void {
  approvalOwnerResolver = fn;
}

/** The sender first, then the window it acts for when that differs. */
function approvalOwnersFor(sender: object): object[] {
  const mirrored = approvalOwnerResolver?.(sender) ?? sender;
  return mirrored === sender ? [sender] : [sender, mirrored];
}

/**
 * A remote controller's bridge answers only a chat's approval, with the rule
 * this computer builds from it (CAN-7865); this computer's windows as before.
 */
function isRemoteResponder(sender: object): boolean {
  return (
    'id' in sender &&
    typeof sender.id === 'number' &&
    isRemoteBridgeSender({ id: sender.id })
  );
}

/**
 * False once a remote controller's pairing is gone or its bridge closed, so
 * an answer in flight then settles nothing (CAN-7865). True for this
 * computer's own windows.
 */
function remotePairingHolds(sender: object): boolean {
  if (!('id' in sender) || typeof sender.id !== 'number') return true;
  const guard = remoteBridgeCommitGuard({ id: sender.id });
  return guard === undefined || guard();
}

function responderIdOf(sender: object): string {
  return 'id' in sender && typeof sender.id === 'number'
    ? `webcontents:${sender.id}`
    : 'webcontents:unknown';
}

function requireWorkspaceId(workspaceId: string | undefined): string {
  if (!workspaceId) {
    throw new Error('workspaceId is required for project-scope approval rules');
  }
  validateId(workspaceId, 'workspaceId');
  return workspaceId;
}

const secretInputRequestSchema = z.strictObject({
  requestId: z.uuid(),
  bindingId: z.uuid(),
  projectId: z.string().min(1).max(256),
  worktreeId: z.string().min(1).max(256),
  chatId: z.string().min(1).max(256),
  secret: z.string().trim().max(16384),
  policyRevision: z.number().int().nonnegative().optional(),
});

export function registerApprovalHandlers(): void {
  registerIpcHandler(
    IPC_CHANNELS.approvalSecretInput,
    (event, value: unknown): boolean => {
      const request = secretInputRequestSchema.safeParse(value);
      // Use the actual local sender; remote-control mirrors may not supply secrets.
      return (
        request.success &&
        resolveApprovalSecretInput(request.data, {
          id: responderIdOf(event.sender),
          owners: [event.sender],
        })
      );
    },
  );
  registerIpcHandler<[ApprovalRespondRequest], boolean>(
    IPC_CHANNELS.approvalRespond,
    (event, req) => {
      validateId(req.requestId, 'requestId');
      validateId(req.projectId, 'projectId');
      validateId(req.worktreeId, 'worktreeId');
      validateId(req.chatId, 'chatId');
      const remote = isRemoteResponder(event.sender);
      if (!isApprovalPromptDecision(req.decision, { hostTarget: remote })) {
        throw new Error('Invalid approval decision');
      }
      if (
        req.policyRevision !== undefined &&
        (!Number.isSafeInteger(req.policyRevision) || req.policyRevision < 0)
      ) {
        throw new Error('Invalid approval policy revision');
      }
      if (!remotePairingHolds(event.sender)) return false;
      return resolveApproval(
        req.requestId,
        req.decision,
        {
          id: responderIdOf(event.sender),
          owners: approvalOwnersFor(event.sender),
          remote,
        },
        req,
        req.policyRevision,
      );
    },
  );

  registerIpcHandler<[ApprovalDismissRequest], boolean>(
    IPC_CHANNELS.approvalDismiss,
    (event, req) => {
      validateId(req.requestId, 'requestId');
      validateId(req.projectId, 'projectId');
      validateId(req.worktreeId, 'worktreeId');
      validateId(req.chatId, 'chatId');
      if (!remotePairingHolds(event.sender)) return false;
      return resolveApproval(
        req.requestId,
        { behavior: 'deny', scope: 'once' },
        {
          id: responderIdOf(event.sender),
          owners: approvalOwnersFor(event.sender),
          remote: isRemoteResponder(event.sender),
        },
        req,
        undefined,
      );
    },
  );

  registerIpcHandler<[], ApprovalRequestEvent[]>(
    IPC_CHANNELS.approvalPendingRequests,
    (event) => pendingApprovalRequests(approvalOwnersFor(event.sender)),
  );

  registerIpcHandler<[ApprovalModeSetRequest], void>(
    IPC_CHANNELS.approvalModeSet,
    async (_event, req) => {
      validateId(req.projectId, 'projectId');
      validateId(req.worktreeId, 'worktreeId');
      validateId(req.chatId, 'chatId');
      // `mode` reaches this chat's durable approval state, and malformed
      // persisted modes do not always fail closed (CAN-3055), so an
      // unvalidated mode could widen what the chat may do without asking.
      // Changing the mode in a chat no longer writes the default permission
      // mode (Settings, Permissions, 2026-11-23).
      if (!isApprovalMode(req.mode)) {
        throw new Error(`Invalid approval mode: ${String(req.mode)}`);
      }
      if (!approvalModeSetter) {
        return;
      }
      await approvalModeSetter(req);
    },
  );

  registerIpcHandler<[ApprovalResolvedDefaultRequest], ApprovalMode>(
    IPC_CHANNELS.approvalResolvedDefault,
    async (_event, req) => {
      validateId(req.projectId, 'projectId');
      if (req.worktreeId) {
        validateId(req.worktreeId, 'worktreeId');
      }
      const resolvedProjectId = resolveApprovalProjectId(
        req.projectId,
        req.worktreeId,
      );
      if (!resolvedProjectId) {
        // Unresolvable target is a read failure, not a user default.
        return UNRESOLVABLE_TARGET_APPROVAL_MODE;
      }
      const surface = surfaceForChat(resolvedProjectId);
      const [workspaceApprovals, manifest, approvalPreferences] =
        await Promise.all([
          readWorkspaceApprovals(resolvedProjectId),
          readWorkspaceApprovalsManifest(resolvedProjectId),
          readApprovalPreferencesForSurface(surface),
        ]);
      return resolveApprovalMode({
        workspaceDefault: workspaceApprovals.defaultMode,
        canopyJsonDefault: manifest.defaultMode,
        surface,
        defaults: approvalPreferences.defaults,
      });
    },
  );

  registerIpcHandler<[ApprovalRulesListRequest], ApprovalRulesListResponse>(
    IPC_CHANNELS.approvalRulesList,
    async (_event, req) => {
      const [project, manifest, preferences] = await Promise.all([
        req.workspaceId
          ? readWorkspaceApprovals(requireWorkspaceId(req.workspaceId))
          : Promise.resolve(null),
        req.workspaceId
          ? readWorkspaceApprovalsManifest(requireWorkspaceId(req.workspaceId))
          : Promise.resolve(null),
        readPreferencesFile(),
      ]);
      return {
        project: project
          ? [
              ...project.rules,
              ...(manifest?.rules.filter((rule) => rule.behavior === 'deny') ??
                []),
            ]
          : [],
        global: preferences.globalApprovalRules,
      };
    },
  );

  registerIpcHandler<[ApprovalRuleAddRequest], void>(
    IPC_CHANNELS.approvalRuleAdd,
    async (_event, req) => {
      validateId(req.rule.id, 'rule.id');
      if (req.scope === 'project') {
        const workspaceId = requireWorkspaceId(req.workspaceId);
        await addWorkspaceApprovalRule(workspaceId, req.rule);
        return;
      }
      await updatePreferencesFile((existing) => ({
        globalApprovalRules: [...existing.globalApprovalRules, req.rule],
      }));
      markGlobalApprovalRulesChanged();
    },
  );

  registerIpcHandler<[ApprovalRuleRemoveRequest], void>(
    IPC_CHANNELS.approvalRuleRemove,
    async (_event, req) => {
      validateId(req.ruleId, 'ruleId');
      if (req.scope === 'project') {
        const workspaceId = requireWorkspaceId(req.workspaceId);
        await removeWorkspaceApprovalRule(workspaceId, req.ruleId);
        return;
      }
      await updatePreferencesFile((existing) => ({
        globalApprovalRules: existing.globalApprovalRules.filter(
          (rule) => rule.id !== req.ruleId,
        ),
      }));
      markGlobalApprovalRulesChanged();
    },
  );
}
