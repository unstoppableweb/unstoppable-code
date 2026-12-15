import { z } from 'zod';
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
import {
  dismissApproval,
  pendingApprovalRequests,
  resolveApproval,
  resolveApprovalSecretInput,
} from '../approvals/pending-approvals';
import { registerIpcHandler } from './register';
import { validateId } from '../lib/validation';
import { isApprovalPromptDecision } from '../approvals/approval-decision-validation';
import {
  isRemoteBridgeSender,
  remoteBridgeCommitGuard,
} from '../remote-control/host/bridge-window';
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
  resolveApprovalDefaultForWorkspace,
  resolveApprovalProjectId,
} from '../lib/approval-mode-resolution';
import { readWorkspaceApprovalsManifest } from '../lib/workspace-approvals-manifest';
import { markGlobalApprovalRulesChanged } from '../approvals/rule-revisions';
import {
  addApprovalRuleInDaemon,
  listApprovalRulesInDaemon,
  removeApprovalRuleInDaemon,
  resolveApprovalDefaultInDaemon,
  setApprovalModeInDaemon,
} from '../canopy-runtime/daemon-approvals-route';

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
 * computer's own windows. Checked on arrival and again right before the
 * answer is forwarded to the daemon.
 */
function pairingCheckAtArrival(sender: object): () => boolean {
  if (!('id' in sender) || typeof sender.id !== 'number') return () => true;
  // Captured now: a later lookup finds nothing once the bridge is torn down,
  // and must not read that as this computer's own window.
  const guard = remoteBridgeCommitGuard({ id: sender.id });
  if (guard !== undefined) return guard;
  return isRemoteBridgeSender({ id: sender.id }) ? () => false : () => true;
}

function responderIdOf(sender: object): string {
  return 'id' in sender && typeof sender.id === 'number'
    ? `webcontents:${sender.id}`
    : 'webcontents:unknown';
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

function requireWorkspaceId(workspaceId: string | undefined): string {
  if (!workspaceId) {
    throw new Error('workspaceId is required for project-scope approval rules');
  }
  validateId(workspaceId, 'workspaceId');
  return workspaceId;
}

export function registerApprovalHandlers(): void {
  // The renderer keeps its IPC channels; main checks who may answer and
  // forwards to the daemon broker (CAN-6995 S4). Cards reach the renderer on
  // IPC_CHANNELS.approvalRequest from prompt-bridge.ts.
  registerIpcHandler<[unknown], boolean>(
    IPC_CHANNELS.approvalSecretInput,
    async (event, value) => {
      const request = secretInputRequestSchema.safeParse(value);
      if (!request.success) return false;
      // Use the actual local sender; remote-control mirrors may not supply secrets.
      return resolveApprovalSecretInput(request.data, {
        id: responderIdOf(event.sender),
        owners: [event.sender],
        remote: isRemoteResponder(event.sender),
      });
    },
  );

  registerIpcHandler<[ApprovalRespondRequest], boolean>(
    IPC_CHANNELS.approvalRespond,
    async (event, req) => {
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
      const pairingHolds = pairingCheckAtArrival(event.sender);
      if (!pairingHolds()) return false;
      return resolveApproval(
        req.requestId,
        req.decision,
        {
          id: responderIdOf(event.sender),
          owners: approvalOwnersFor(event.sender),
          remote,
          stillAuthorized: pairingHolds,
        },
        req,
        req.policyRevision,
      );
    },
  );

  registerIpcHandler<[ApprovalDismissRequest], boolean>(
    IPC_CHANNELS.approvalDismiss,
    async (event, req) => {
      validateId(req.requestId, 'requestId');
      validateId(req.projectId, 'projectId');
      validateId(req.worktreeId, 'worktreeId');
      validateId(req.chatId, 'chatId');
      const pairingHolds = pairingCheckAtArrival(event.sender);
      if (!pairingHolds()) return false;
      return dismissApproval(
        req.requestId,
        {
          id: responderIdOf(event.sender),
          owners: approvalOwnersFor(event.sender),
          remote: isRemoteResponder(event.sender),
          stillAuthorized: pairingHolds,
        },
        req,
      );
    },
  );

  registerIpcHandler<[], ApprovalRequestEvent[]>(
    IPC_CHANNELS.approvalPendingRequests,
    (event) => pendingApprovalRequests(approvalOwnersFor(event.sender)),
  );

  registerIpcHandler<[ApprovalModeSetRequest], void>(
    IPC_CHANNELS.approvalModeSet,
    async (event, req) => {
      await setApprovalModeInDaemon(req, event.sender, approvalModeSetter);
    },
  );

  registerIpcHandler<[ApprovalResolvedDefaultRequest], ApprovalMode>(
    IPC_CHANNELS.approvalResolvedDefault,
    async (event, req) => {
      return resolveApprovalDefaultInDaemon(req, event.sender, async () => {
        const resolvedProjectId = resolveApprovalProjectId(
          req.projectId,
          req.worktreeId,
        );
        return resolvedProjectId
          ? resolveApprovalDefaultForWorkspace(resolvedProjectId)
          : UNRESOLVABLE_TARGET_APPROVAL_MODE;
      });
    },
  );

  registerIpcHandler<[ApprovalRulesListRequest], ApprovalRulesListResponse>(
    IPC_CHANNELS.approvalRulesList,
    async (event, req) => {
      return listApprovalRulesInDaemon(req, event.sender, async () => {
        const workspaceId = req.workspaceId
          ? requireWorkspaceId(req.workspaceId)
          : undefined;
        const [project, manifest, preferences] = await Promise.all([
          workspaceId ? readWorkspaceApprovals(workspaceId) : null,
          workspaceId ? readWorkspaceApprovalsManifest(workspaceId) : null,
          readPreferencesFile(),
        ]);
        return {
          project: project
            ? [
                ...project.rules,
                ...(manifest?.rules.filter(
                  (rule) => rule.behavior === 'deny',
                ) ?? []),
              ]
            : [],
          global: preferences.globalApprovalRules,
        };
      });
    },
  );

  registerIpcHandler<[ApprovalRuleAddRequest], void>(
    IPC_CHANNELS.approvalRuleAdd,
    async (event, req) => {
      await addApprovalRuleInDaemon(req, event.sender, async () => {
        if (req.scope === 'project') {
          await addWorkspaceApprovalRule(
            requireWorkspaceId(req.workspaceId),
            req.rule,
          );
          return;
        }
        // A widening is never queued for a later replay: while the daemon
        // cannot take it, the save is refused with a typed error (CAN-9909).
        await updatePreferencesFile(
          (existing) => ({
            globalApprovalRules: [...existing.globalApprovalRules, req.rule],
          }),
          undefined,
          { route: 'internal', conditional: req.rule.behavior !== 'deny' },
        );
        markGlobalApprovalRulesChanged();
      });
    },
  );

  registerIpcHandler<[ApprovalRuleRemoveRequest], void>(
    IPC_CHANNELS.approvalRuleRemove,
    async (event, req) => {
      await removeApprovalRuleInDaemon(req, event.sender, async () => {
        if (req.scope === 'project') {
          await removeWorkspaceApprovalRule(
            requireWorkspaceId(req.workspaceId),
            req.ruleId,
          );
          return;
        }
        // The outbox checks removal against the serialized document, including
        // earlier queued denies that a separate read here could miss.
        await updatePreferencesFile((existing) => ({
          globalApprovalRules: existing.globalApprovalRules.filter(
            (rule) => rule.id !== req.ruleId,
          ),
        }));
        markGlobalApprovalRulesChanged();
      });
    },
  );
}
