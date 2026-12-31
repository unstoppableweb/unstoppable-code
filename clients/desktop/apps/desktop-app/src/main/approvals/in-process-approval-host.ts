import { createCanopyDispatcher } from '@canopy/core-runtime/runtime/dispatcher';
import { createInProcessCanopyClient } from '@canopy/core-runtime/runtime/in-process-client';
import {
  CORE_APPROVAL_PENDING_DEFINITIONS,
  createApprovalPendingHandlers,
} from '@canopy/core-runtime/node/agent/approvals/daemon-approval-pending-module';
import { CORE_APPROVAL_PENDING_GRANTS } from '@canopy/protocol/canopy-core';
import {
  ApprovalResponderIneligibleError,
  type ApprovalPendingHost,
} from '../canopy-runtime/daemon-approval-pending-route';

let host: ApprovalPendingHost | null = null;

function eligible(stillEligible: (() => boolean) | undefined): void {
  if (stillEligible !== undefined && !stillEligible()) {
    throw new ApprovalResponderIneligibleError();
  }
}

function createInProcessApprovalPendingHost(): ApprovalPendingHost {
  const dispatcher = createCanopyDispatcher({
    profile: 'core',
    definitions: CORE_APPROVAL_PENDING_DEFINITIONS,
    handlers: createApprovalPendingHandlers(),
  });
  const client = createInProcessCanopyClient(dispatcher, {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:approval-host',
    authorityId: 'electron-main:in-process-approvals',
    interfaceKind: 'desktop',
    grants: [
      CORE_APPROVAL_PENDING_GRANTS.host,
      CORE_APPROVAL_PENDING_GRANTS.read,
      CORE_APPROVAL_PENDING_GRANTS.respond,
    ],
  });
  return {
    kind: 'in-process',
    open: ({ signal, ...params }) =>
      client.instruction(
        'core.approval.pending.open',
        params,
        signal ? { signal } : {},
      ),
    cancel: (requestId, reason) =>
      client.instruction('core.approval.pending.cancel', { requestId, reason }),
    revise: (params) =>
      client.instruction('core.approval.pending.revise', params),
    hostRelease: (params, stillEligible) => {
      eligible(stillEligible);
      return client.instruction('core.approval.pending.hostRelease', params);
    },
    list: (params) =>
      client.query('core.approval.pending.list', {
        ...params,
        secretPlaces: true,
      }),
    listEvery: async ({ forPairedDevice }) => {
      const { pending } = await client.query('core.approval.pending.list', {
        projectId: null,
        worktreeId: null,
        chatId: null,
        forPairedDevice,
        secretPlaces: true,
      });
      return pending;
    },
    respond: (params, stillEligible) => {
      eligible(stillEligible);
      return client.instruction('core.approval.pending.respond', params, {
        metadata: { idempotencyKey: params._meta.idempotencyKey },
      });
    },
    dismiss: (params, stillEligible) => {
      eligible(stillEligible);
      return client.instruction('core.approval.pending.dismiss', params);
    },
    secretInput: (params, stillEligible) => {
      eligible(stillEligible);
      return client.instruction('core.approval.pending.secretInput', params);
    },
    openEvents: async ({ onEvent, onEnd, ...params }) => {
      const handle = await client.openStream('core.approval.pending.events', {
        ...params,
        cursor: null,
        secretPlaces: true,
      });
      let closed = false;
      const unsubscribe = handle.onFrame((frame) => {
        if ('item' in frame) onEvent(frame.item);
        else if (!closed) {
          closed = true;
          onEnd?.();
        }
      });
      return (): void => {
        closed = true;
        unsubscribe();
        handle.close();
      };
    },
  };
}

export function getInProcessApprovalPendingHost(): ApprovalPendingHost {
  host ??= createInProcessApprovalPendingHost();
  return host;
}
