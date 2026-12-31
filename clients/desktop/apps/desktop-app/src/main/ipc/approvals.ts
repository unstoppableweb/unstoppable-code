import { z } from 'zod';
import {
  IPC_CHANNELS,
  type ApprovalDismissRequest,
  type ApprovalMode,
  type ApprovalModeSetRequest,
  type ApprovalModeSetResponse,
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
  resolveApproval,
  resolveApprovalSecretInput,
} from '../approvals/pending-approvals';
import { installDaemonRequestCards } from '../approvals/daemon-request-cards';
import { listOpenApprovals } from '../approvals/open-approvals';
import { registerIpcHandler } from './register';
import { chatAccessChanged } from '../agent-secrets/ambient-env';
import { validateId } from '../lib/validation';
import { isApprovalPromptDecision } from '../approvals/approval-decision-validation';
import {
  isRemoteBridgeSender,
  remoteBridgeCommitGuard,
} from '../remote-control/host/bridge-window';
import {
  PairedChatRefusedError,
  pairedTaskOpen,
} from '../remote-control/host/paired-chat-access';
import { readWorkspaceApprovals } from '../lib/approvals-persistence';
import { readPreferencesFile } from '../lib/preferences-store';
import {
  UNRESOLVABLE_TARGET_APPROVAL_MODE,
  resolveApprovalDefaultForWorkspace,
  resolveApprovalProjectId,
} from '../lib/approval-mode-resolution';
import { readWorkspaceApprovalsManifest } from '../lib/workspace-approvals-manifest';
import {
  addApprovalRuleInDaemon,
  listApprovalRulesInDaemon,
  removeApprovalRuleInDaemon,
  resolveApprovalDefaultInDaemon,
  setApprovalModeInDaemon,
  type ApprovalModeApplier,
} from '../canopy-runtime/daemon-approvals-route';

type ApprovalModeSetter = ApprovalModeApplier;

let approvalModeSetter: ApprovalModeSetter | null = null;

export function setApprovalModeSetter(fn: ApprovalModeSetter | null): void {
  approvalModeSetter = fn;
}

type ApprovalOwnerResolver = (sender: object) => object;

let approvalOwnerResolver: ApprovalOwnerResolver | null = null;

export function setApprovalOwnerResolver(
  fn: ApprovalOwnerResolver | null,
): void {
  approvalOwnerResolver = fn;
}

function approvalOwnersFor(sender: object): object[] {
  const mirrored = approvalOwnerResolver?.(sender) ?? sender;
  return mirrored === sender ? [sender] : [sender, mirrored];
}

function isRemoteResponder(sender: object): boolean {
  return (
    'id' in sender &&
    typeof sender.id === 'number' &&
    isRemoteBridgeSender({ id: sender.id })
  );
}

function pairingCheckAtArrival(sender: object): () => boolean {
  if (!('id' in sender) || typeof sender.id !== 'number') return () => true;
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
  const cards = installDaemonRequestCards();
  registerIpcHandler<[unknown], boolean>(
    IPC_CHANNELS.approvalSecretInput,
    async (event, value) => {
      const request = secretInputRequestSchema.safeParse(value);
      if (!request.success) return false;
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
      if (remote && !pairedTaskOpen(req)) return false;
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
      const remote = isRemoteResponder(event.sender);
      if (remote && !pairedTaskOpen(req)) return false;
      const pairingHolds = pairingCheckAtArrival(event.sender);
      if (!pairingHolds()) return false;
      return dismissApproval(
        req.requestId,
        {
          id: responderIdOf(event.sender),
          owners: approvalOwnersFor(event.sender),
          remote,
          stillAuthorized: pairingHolds,
        },
        req,
      );
    },
  );

  registerIpcHandler<[], ApprovalRequestEvent[]>(
    IPC_CHANNELS.approvalPendingRequests,
    async (event) => {
      const forPairedDevice = isRemoteResponder(event.sender);
      const pairingHolds = pairingCheckAtArrival(event.sender);
      const requests = await listOpenApprovals({
        cards,
        owners: () => approvalOwnersFor(event.sender),
        forPairedDevice,
      });
      return pairingHolds() ? requests : [];
    },
  );

  registerIpcHandler<[ApprovalModeSetRequest], void | ApprovalModeSetResponse>(
    IPC_CHANNELS.approvalModeSet,
    async (event, req) => {
      if (isRemoteResponder(event.sender) && !pairedTaskOpen(req))
        throw new PairedChatRefusedError();
      const { projectId, worktreeId, chatId } = req;
      try {
        return await setApprovalModeInDaemon(
          req,
          event.sender,
          approvalModeSetter,
        );
      } finally {
        chatAccessChanged({ projectId, worktreeId, chatId });
      }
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
      await addApprovalRuleInDaemon(req, event.sender);
    },
  );

  registerIpcHandler<[ApprovalRuleRemoveRequest], void>(
    IPC_CHANNELS.approvalRuleRemove,
    async (event, req) => {
      await removeApprovalRuleInDaemon(req, event.sender);
    },
  );
}
