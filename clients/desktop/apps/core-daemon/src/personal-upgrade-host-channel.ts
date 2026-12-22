import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
  defineRuntimeModule,
  type CanopyDispatcherInstructionHandlerMap,
  type CanopyDispatcherStreamHandlerMap,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  PersonalUpgradeAccountChangedError,
  PersonalUpgradeDestinationUnavailableError,
  PersonalUpgradeInvalidCanopyJsonError,
  type PersonalUpgradeCreateOutcome,
  type PersonalUpgradeCreationOptions,
  type PersonalUpgradeMaterializationPort,
  type PersonalUpgradeWorkspace,
} from '@canopy/core-runtime/node/workspace/personal-upgrade-conversion';
import {
  CANOPY_DAEMON_LEASED_PRINCIPAL_ID,
  CANOPY_DAEMON_OWNER_PRINCIPAL_ID,
  CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_GRANTS,
  CORE_WORKSPACE_PERSONAL_UPGRADE_HOST_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_PERSONAL_UPGRADE_HOST_STREAM_DEFINITIONS,
  CoreWorkspacePersonalUpgradeHostReplySchema,
  CoreWorkspacePersonalUpgradeHostRequestSchema,
  type CanopyErrorKind,
  type CoreWorkspacePersonalUpgradeHostReply,
  type CoreWorkspacePersonalUpgradeHostRequest,
  type CoreWorkspacePersonalUpgradeHostRespondResult,
} from '@canopy/protocol/canopy-core';

/*
 * CAN-9912 L6: peer-only daemon-to-desktop host callback channel for
 * `core.workspace.personalUpgrade.convert`. Core-daemon owns
 * `<data>/personal-organization-upgrade.json` and the durable conversion state
 * machine, and delegates local project materialization (`createSingle`,
 * `createMulti`) and desktop renderer context-switch notifications
 * (`notifyContextSwitched`) to Electron main's proven peer with zero host
 * paths or credentials on the wire.
 */

export const CORE_WORKSPACE_PERSONAL_UPGRADE_HOST_OPERATIONS: readonly string[] =
  [
    ...Object.keys(CORE_WORKSPACE_PERSONAL_UPGRADE_HOST_STREAM_DEFINITIONS),
    ...Object.keys(
      CORE_WORKSPACE_PERSONAL_UPGRADE_HOST_INSTRUCTION_DEFINITIONS,
    ),
  ];

type StreamDefinitions =
  typeof CORE_WORKSPACE_PERSONAL_UPGRADE_HOST_STREAM_DEFINITIONS;
type InstructionDefinitions =
  typeof CORE_WORKSPACE_PERSONAL_UPGRADE_HOST_INSTRUCTION_DEFINITIONS;
type RequestSink = Parameters<
  CanopyDispatcherStreamHandlerMap<StreamDefinitions>['core.workspace.personalUpgrade.hostRequests']
>[2];

export const PERSONAL_UPGRADE_HOST_CREATE_TIMEOUT_MS = 10 * 60_000;
export const PERSONAL_UPGRADE_HOST_NOTIFY_TIMEOUT_MS = 5_000;
export const PERSONAL_UPGRADE_HOST_MAX_PENDING = 16;

interface Responder {
  readonly clientInstanceId: string;
  readonly leaseId: string;
  readonly sink: RequestSink;
}

interface PendingCreate {
  readonly kind: 'create';
  readonly responder: Responder;
  readonly deadlineAtMs: number;
  readonly beforeMutation: () => Promise<void>;
  readonly onMemberCreated: (projectId: string) => Promise<void>;
  readonly resolve: (outcome: PersonalUpgradeCreateOutcome) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

interface PendingNotify {
  readonly kind: 'notify';
  readonly responder: Responder;
  readonly deadlineAtMs: number;
  readonly resolve: () => void;
  readonly cleanup: () => void;
}

type PendingEntry = PendingCreate | PendingNotify;

export interface PersonalUpgradeHostChannelOptions {
  readonly now?: () => number;
  readonly createTimeoutMs?: number;
  readonly notifyTimeoutMs?: number;
  readonly maxPending?: number;
  readonly onResponderAttached?: () => void;
}

export interface PersonalUpgradeHostChannel {
  readonly module: RuntimeModule;
  readonly materialization: PersonalUpgradeMaterializationPort;
  notifyContextSwitched(organizationId: string): Promise<void>;
  hasResponder(): boolean;
  leaseEnded(leaseId: string): void;
  close(): void;
}

function hostError(
  kind: CanopyErrorKind,
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message,
    retry: { kind: 'never' },
  });
}

function isProvenPeer(context: CanopyHandlerContext): boolean {
  const { caller } = context;
  const provenPrincipal =
    caller.principalId === CANOPY_DAEMON_OWNER_PRINCIPAL_ID ||
    (caller.principalId === CANOPY_DAEMON_LEASED_PRINCIPAL_ID &&
      caller.dispatchTagPrincipal === DESKTOP_DISPATCH_TAG_PRINCIPAL);
  return (
    provenPrincipal &&
    caller.interfaceKind === 'desktop' &&
    caller.grants.includes(
      CORE_WORKSPACE_PERSONAL_UPGRADE_CONVERSION_GRANTS.write,
    )
  );
}

function provenLeaseOf(context: CanopyHandlerContext): string {
  const { lease } = context;
  if (!lease || !isProvenPeer(context)) {
    throw hostError(
      'permission_denied',
      'Personal upgrade host channel requires the launching desktop peer.',
    );
  }
  return lease.leaseId;
}

function errorFromHostCode(
  code: Extract<
    CoreWorkspacePersonalUpgradeHostReply,
    { kind: 'error' }
  >['code'],
): Error {
  switch (code) {
    case 'account-changed':
      return new PersonalUpgradeAccountChangedError();
    case 'destination-unavailable':
      return new PersonalUpgradeDestinationUnavailableError();
    case 'invalid-canopy-json':
      return new PersonalUpgradeInvalidCanopyJsonError();
    case 'unavailable':
      return new Error('Personal upgrade host materialization unavailable');
    case 'failed':
      return new Error('Personal upgrade host materialization failed');
  }
}

export function createPersonalUpgradeHostChannel(
  options: PersonalUpgradeHostChannelOptions = {},
): PersonalUpgradeHostChannel {
  const now = options.now ?? Date.now;
  const createTimeoutMs =
    options.createTimeoutMs ?? PERSONAL_UPGRADE_HOST_CREATE_TIMEOUT_MS;
  const notifyTimeoutMs =
    options.notifyTimeoutMs ?? PERSONAL_UPGRADE_HOST_NOTIFY_TIMEOUT_MS;
  const maxPending = options.maxPending ?? PERSONAL_UPGRADE_HOST_MAX_PENDING;

  const pending = new Map<string, PendingEntry>();
  let responder: Responder | null = null;
  let closed = false;

  const failPendingForResponder = (bound: Responder, reason: string): void => {
    for (const [id, entry] of Array.from(pending)) {
      if (entry.responder !== bound) continue;
      pending.delete(id);
      entry.cleanup();
      if (entry.kind === 'create') {
        entry.reject(new Error(reason));
      } else {
        entry.resolve();
      }
    }
  };

  const release = (bound: Responder): void => {
    if (responder !== bound) return;
    responder = null;
    failPendingForResponder(
      bound,
      'Personal upgrade host disconnected during materialization',
    );
  };

  const open: CanopyDispatcherStreamHandlerMap<StreamDefinitions>['core.workspace.personalUpgrade.hostRequests'] =
    (_params, context, sink) => {
      const leaseId = provenLeaseOf(context);
      if (closed) {
        throw hostError('unavailable', 'Personal upgrade host channel closed.');
      }
      if (responder) {
        throw hostError(
          'failed_precondition',
          'A personal upgrade host responder is already attached.',
        );
      }
      const bound: Responder = {
        clientInstanceId: context.caller.clientInstanceId,
        leaseId,
        sink,
      };
      responder = bound;
      try {
        options.onResponderAttached?.();
      } catch {
        // Recovery trigger observers must never abort responder registration.
      }
      return Promise.resolve(() => release(bound));
    };

  const respond: CanopyDispatcherInstructionHandlerMap<InstructionDefinitions>['core.workspace.personalUpgrade.hostRespond'] =
    async (
      params,
      context,
    ): Promise<CoreWorkspacePersonalUpgradeHostRespondResult> => {
      const leaseId = provenLeaseOf(context);
      const bound = responder;
      if (
        !bound ||
        bound.leaseId !== leaseId ||
        bound.clientInstanceId !== context.caller.clientInstanceId
      ) {
        throw hostError(
          'permission_denied',
          'Caller is not the active personal upgrade host responder.',
        );
      }
      const parsed = CoreWorkspacePersonalUpgradeHostReplySchema.safeParse(
        params.reply,
      );
      if (!parsed.success) {
        throw hostError('invalid_argument', 'Invalid personal upgrade reply.');
      }
      const reply = parsed.data;
      const entry = pending.get(reply.requestId);
      if (!entry || entry.responder !== bound) {
        return { ok: false, errorCode: 'not-found' };
      }
      if (now() >= entry.deadlineAtMs) {
        pending.delete(reply.requestId);
        entry.cleanup();
        if (entry.kind === 'create') {
          entry.reject(new Error('Personal upgrade host request expired'));
        } else {
          entry.resolve();
        }
        return { ok: false, errorCode: 'not-found' };
      }

      if (reply.kind === 'before-mutation') {
        if (entry.kind !== 'create') {
          throw hostError(
            'invalid_argument',
            'before-mutation is only valid for materialization requests.',
          );
        }
        try {
          await entry.beforeMutation();
          return { ok: true };
        } catch (error) {
          if (error instanceof PersonalUpgradeAccountChangedError) {
            return { ok: false, errorCode: 'account-changed' };
          }
          if (error instanceof PersonalUpgradeDestinationUnavailableError) {
            return { ok: false, errorCode: 'destination-unavailable' };
          }
          throw error;
        }
      }

      if (reply.kind === 'member-created') {
        if (entry.kind !== 'create') {
          throw hostError(
            'invalid_argument',
            'member-created is only valid for materialization requests.',
          );
        }
        await entry.onMemberCreated(reply.projectId);
        return { ok: true };
      }

      pending.delete(reply.requestId);
      entry.cleanup();

      if (reply.kind === 'notified') {
        if (entry.kind !== 'notify') {
          throw hostError(
            'invalid_argument',
            'notified reply does not match a materialization request.',
          );
        }
        entry.resolve();
        return { ok: true };
      }

      if (entry.kind !== 'create') {
        entry.resolve();
        return { ok: true };
      }

      if (reply.kind === 'complete') {
        entry.resolve(reply.outcome);
        return { ok: true };
      }

      entry.reject(errorFromHostCode(reply.code));
      return { ok: true };
    };

  function sendCreate(
    request: Extract<
      CoreWorkspacePersonalUpgradeHostRequest,
      { method: 'createSingle' | 'createMulti' }
    >,
    creationOptions: PersonalUpgradeCreationOptions,
  ): Promise<PersonalUpgradeCreateOutcome> {
    const bound = responder;
    // The responder can detach after recovery starts. Reject just like an
    // in-flight disconnect so the journal stays pending for the next peer.
    if (closed || !bound) {
      return Promise.reject(
        new Error('Personal upgrade host disconnected before materialization'),
      );
    }
    if (pending.size >= maxPending) {
      return Promise.resolve({ ok: false, code: 'unavailable' });
    }
    if ((bound.sink.buffered?.() ?? 0) >= maxPending) {
      return Promise.resolve({ ok: false, code: 'unavailable' });
    }
    const validated =
      CoreWorkspacePersonalUpgradeHostRequestSchema.safeParse(request);
    if (!validated.success) {
      return Promise.resolve({ ok: false, code: 'create-failed' });
    }
    let emitted: unknown = null;
    try {
      emitted = bound.sink.emit(validated.data);
    } catch {
      emitted = null;
    }
    if (emitted === null) {
      return Promise.resolve({ ok: false, code: 'unavailable' });
    }
    return new Promise<PersonalUpgradeCreateOutcome>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        pending.delete(request.requestId);
        reject(new Error('Personal upgrade host materialization timed out'));
      }, createTimeoutMs);
      timer.unref?.();

      const cleanup = (): void => {
        clearTimeout(timer);
      };

      const entry: PendingCreate = {
        kind: 'create',
        responder: bound,
        deadlineAtMs: request.deadlineAtMs,
        beforeMutation: creationOptions.beforeMutation,
        onMemberCreated: creationOptions.onMemberCreated,
        resolve: (outcome) => {
          if (settled) return;
          settled = true;
          resolve(outcome);
        },
        reject: (error) => {
          if (settled) return;
          settled = true;
          reject(error);
        },
        cleanup,
      };
      pending.set(request.requestId, entry);
      if (responder !== bound) {
        pending.delete(request.requestId);
        cleanup();
        entry.reject(
          new Error('Personal upgrade host disconnected while sending request'),
        );
      }
    });
  }

  const materialization: PersonalUpgradeMaterializationPort = {
    createSingle(
      workspace: PersonalUpgradeWorkspace,
      organizationId: string,
      creationKey: string,
      projectId: string | undefined,
      creationOptions: PersonalUpgradeCreationOptions,
    ): Promise<PersonalUpgradeCreateOutcome> {
      const requestId = randomUUID();
      const deadlineAtMs = now() + createTimeoutMs;
      return sendCreate(
        {
          requestId,
          deadlineAtMs,
          method: 'createSingle',
          accountId: creationOptions.identity.accountId,
          organizationId,
          workspaceId: workspace.workspaceId,
          workspaceName: workspace.name,
          creationKey,
          ...(projectId !== undefined ? { projectId } : {}),
        },
        creationOptions,
      );
    },
    createMulti(
      workspace: PersonalUpgradeWorkspace,
      organizationId: string,
      creationOptions: PersonalUpgradeCreationOptions,
    ): Promise<PersonalUpgradeCreateOutcome> {
      const requestId = randomUUID();
      const deadlineAtMs = now() + createTimeoutMs;
      return sendCreate(
        {
          requestId,
          deadlineAtMs,
          method: 'createMulti',
          accountId: creationOptions.identity.accountId,
          organizationId,
          workspaceId: workspace.workspaceId,
          workspaceName: workspace.name,
        },
        creationOptions,
      );
    },
  };

  function notifyContextSwitched(organizationId: string): Promise<void> {
    const bound = responder;
    if (closed || !bound || pending.size >= maxPending) {
      return Promise.resolve();
    }
    const requestId = randomUUID();
    const deadlineAtMs = now() + notifyTimeoutMs;
    const validated = CoreWorkspacePersonalUpgradeHostRequestSchema.safeParse({
      requestId,
      deadlineAtMs,
      method: 'notifyContextSwitched',
      organizationId,
    });
    if (!validated.success) return Promise.resolve();
    let emitted: unknown = null;
    try {
      emitted = bound.sink.emit(validated.data);
    } catch {
      emitted = null;
    }
    if (emitted === null) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(() => {
        pending.delete(requestId);
        done();
      }, notifyTimeoutMs);
      timer.unref?.();
      const cleanup = (): void => {
        clearTimeout(timer);
      };
      pending.set(requestId, {
        kind: 'notify',
        responder: bound,
        deadlineAtMs,
        resolve: done,
        cleanup,
      });
      if (responder !== bound) {
        pending.delete(requestId);
        cleanup();
        done();
      }
    });
  }

  const module = defineRuntimeModule({
    name: 'core.workspace.personalUpgrade.host',
    plane: 'core',
    definitions: {
      queries: {},
      instructions:
        CORE_WORKSPACE_PERSONAL_UPGRADE_HOST_INSTRUCTION_DEFINITIONS,
      streams: CORE_WORKSPACE_PERSONAL_UPGRADE_HOST_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {},
      instructions: {
        'core.workspace.personalUpgrade.hostRespond': respond,
      },
      streams: {
        'core.workspace.personalUpgrade.hostRequests': open,
      },
    },
  });

  return {
    module,
    materialization,
    notifyContextSwitched,
    hasResponder: () => responder !== null,
    leaseEnded(leaseId) {
      const bound = responder;
      if (!bound || bound.leaseId !== leaseId) return;
      release(bound);
      bound.sink.end(
        'error',
        hostError('unavailable', 'Personal upgrade host lease ended.').payload,
      );
    },
    close() {
      closed = true;
      const bound = responder;
      if (!bound) return;
      release(bound);
      bound.sink.end(
        'error',
        hostError('unavailable', 'Personal upgrade host channel closed.')
          .payload,
      );
    },
  };
}
