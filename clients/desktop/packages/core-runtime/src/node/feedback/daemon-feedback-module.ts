/**
 * `core.feedback.*` on core-daemon (CAN-4171 / CAN-9905): turn ratings with
 * the single-writer outbox (`turn_feedback_outbox`) and organization memory
 * feedback, over the CAN-6997 Cloud account authority and request port.
 *
 * Security invariants:
 * - Peer-only grants (`FEEDBACK_GRANTS.read`, `FEEDBACK_GRANTS.write`): only
 *   the launching desktop's proven peer receives them (never ordinary peers or
 *   renderer windows).
 * - Local-only builds refuse `core.feedback.turn.*` with `failed_precondition`
 *   before any Cloud call or outbox write, and answer `{ recorded: false }` for
 *   `core.feedback.submit`.
 * - Organization memory feedback enforces the same capability, allowlisted
 *   organization list, per-organization billing-lapse, and credential-generation
 *   gates as Electron main's memory client before sending, returning
 *   `{ recorded: false }` on any denial so membership is never revealed.
 */

import { randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  CanopyCallerDescriptor,
  CoreOrgProjectLinksListResult,
} from '@canopy/protocol/canopy-core';
import {
  CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
  CORE_FEEDBACK_QUERY_DEFINITIONS,
  FEEDBACK_GRANTS,
} from '@canopy/protocol/canopy-core/core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { normalizeOrganizationExternalId } from '@canopy/protocol/canopy-server/account-snapshot';
import { isOrgTeamsLapsed } from '@canopy/protocol/canopy-server/org-billing-state-parsing';
import { AI_CREDITS_WORK_OWNER_HEADER } from '@canopy/protocol/llm-gateway';
import { MEMORY_SEARCH_CAPABILITY } from '@canopy/protocol/memory';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import {
  createCoreFeedbackHandlers,
  type CoreFeedbackHost,
  type CoreFeedbackMemoryRequest,
} from '../../feedback/handlers';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import type { StorageOwnershipRow } from '../../storage';
import type {
  DaemonCloudAccountServices,
  DaemonCloudEndpoint,
} from '../cloud-account/daemon';
import {
  hasCloudAccountCredential,
  isGuestCloudAccount,
} from '../cloud-account/record';
import type { CloudAccountRequestRefusal } from '../cloud-account/request-port';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import type { DaemonWorkspaceContextStore } from '../workspace/daemon-workspace-context';
import {
  createDaemonTurnFeedbackOutbox,
  type DaemonTurnFeedbackOutbox,
} from './turn-feedback-outbox';

/** Only the launching desktop's proven peer (Electron main) receives these. */
export const DAEMON_FEEDBACK_CALLER_GRANTS: Readonly<
  CanopyCallerDescriptor['grants']
> = [FEEDBACK_GRANTS.read, FEEDBACK_GRANTS.write];

/** Matches `RENDERER_RELAY_LIMITS.maxReplyBytes` so list replies fit over the relay. */
export const DAEMON_FEEDBACK_LIST_REPLY_BYTES = 1024 * 1024;

const TURN_FEEDBACK_TIMEOUT_MS = 10_000;
const MEMORY_FEEDBACK_TIMEOUT_MS = 4_000;

export type DaemonFeedbackWorkOwnerResolver = (turn: {
  clientChatId: string;
  projectId?: string;
  worktreeId?: string;
}) => Promise<string | undefined>;

export type DaemonFeedbackOrgProjectLinksReader = (params: {
  readonly organizationId?: string;
  readonly includeDismissed?: boolean;
}) => Promise<CoreOrgProjectLinksListResult>;

export interface DaemonFeedbackModuleOptions {
  readonly dataRoot: string;
  /** Host operating system for Windows rename retries (`PlatformServices.os`). */
  readonly platform: string | null;
  /** Daemon build version, sent as `appVersion` on turn ratings. */
  readonly buildVersion: string;
  /** True when the daemon's egress profile turns Cloud off. */
  readonly localOnly: boolean | (() => boolean);
  readonly cloud: DaemonCloudEndpoint | null;
  readonly cloudAccount?: Pick<
    DaemonCloudAccountServices,
    'authority' | 'requests'
  >;
  /** Daemon workspace navigation context, used to attribute linked personal single-repo workspaces. */
  readonly workspaceContext?: Pick<DaemonWorkspaceContextStore, 'get'>;
  /** Daemon org-project links reader, paired with `workspaceContext` for linked personal workspaces. */
  readonly listOrgProjectLinks?: DaemonFeedbackOrgProjectLinksReader;
  /** Compiled storage ownership rows by default; writes refuse unless daemon owns `turn_feedback_outbox`. */
  readonly ownership?: readonly StorageOwnershipRow[];
  /** Optional override for work-owner resolution (defaults to persisted W5 workspace owner). */
  readonly resolveWorkOwner?: DaemonFeedbackWorkOwnerResolver;
  readonly listReplyBytes?: number;
  readonly now?: () => number;
  readonly onOutboxWriteError?: (error: unknown) => void;
}

export interface DaemonFeedbackModule {
  readonly module: RuntimeModule;
  /** Uploads queued ratings the signed-in account may send. Single-flight. */
  flush(): Promise<void>;
  /**
   * Triggers a non-blocking flush (e.g. on account change or confirmation).
   * If a flush is already in flight, queues one follow-up pass once it settles.
   */
  triggerFlush(): void;
  readonly outbox: DaemonTurnFeedbackOutbox;
}

class DaemonFeedbackCloudError extends Error {
  constructor(
    readonly category: 'http' | 'refused' | 'local-only',
    readonly status?: number,
    readonly reason?: CloudAccountRequestRefusal['reason'],
  ) {
    super(
      category === 'http'
        ? `Cloud feedback HTTP ${status ?? 'unknown'}`
        : category === 'refused'
          ? `Cloud feedback refused (${reason ?? 'unknown'})`
          : 'Turn feedback is off in a local-only build.',
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function normalizedOrgList(value: unknown): string[] {
  const out: string[] = [];
  for (const item of stringList(value)) {
    const normalized = normalizeOrganizationExternalId(item);
    if (normalized !== null) out.push(normalized);
  }
  return out;
}

function isRetryableFeedbackError(error: unknown): boolean {
  if (!(error instanceof DaemonFeedbackCloudError)) return true;
  if (error.category === 'local-only') return false;
  if (error.category === 'http') {
    const status = error.status;
    if (status === undefined || status === 401 || status === 429) return true;
    return status < 400 || status >= 500;
  }
  // `refused`: signed-out, offline, expired/401-evicted, stale, unavailable, etc.
  // keep the rating queued; only caller-bug refusals drop.
  return (
    error.reason !== 'invalid_request' &&
    error.reason !== 'path' &&
    error.reason !== 'audience'
  );
}

function isGoneFeedbackError(error: unknown): boolean {
  return (
    error instanceof DaemonFeedbackCloudError &&
    error.category === 'http' &&
    error.status === 404
  );
}

function isEnoent(error: unknown): boolean {
  return isRecord(error) && error['code'] === 'ENOENT';
}

/**
 * Translates a legacy Cowork chat-project id via `<dataRoot>/cowork-migration-map.json`.
 * Returns `legacyId` when no map file exists or it has no entry, and `undefined`
 * (fail closed) if the file is a symlink or unreadable/corrupt.
 */
async function resolveLegacyCoworkWorkspaceId(
  dataRoot: string,
  legacyId: string,
): Promise<string | undefined> {
  const mapPath = join(dataRoot, 'cowork-migration-map.json');
  try {
    const info = await lstat(mapPath);
    if (info.isSymbolicLink() || !info.isFile()) return undefined;
    const raw = await readFile(mapPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      parsed['version'] !== 1 ||
      !isRecord(parsed['idMap'])
    ) {
      return undefined;
    }
    const mapped = parsed['idMap'][legacyId];
    return typeof mapped === 'string' && mapped.length > 0 ? mapped : legacyId;
  } catch (error) {
    if (isEnoent(error)) return legacyId;
    return undefined;
  }
}

/**
 * Resolves the work owner (`personal` or `org:<uuid>`) of a rated turn from
 * persisted W5 workspace manifests, the Cowork legacy migration map, and the
 * daemon's workspace context + org-project links authority. Returns `undefined`
 * whenever owner authority is absent, unreadable, malformed, or ambiguous
 * (including potentially linked personal single-repo workspaces whose org-link
 * status cannot be proven unlinked), so a rating never guesses or clears
 * existing organization attribution on re-rate.
 */
function createW5FeedbackWorkOwnerResolver(deps: {
  readonly dataRoot: string;
  readonly workspaceContext?: Pick<DaemonWorkspaceContextStore, 'get'>;
  readonly listOrgProjectLinks?: DaemonFeedbackOrgProjectLinksReader;
  readonly cloudAccount?: Pick<DaemonCloudAccountServices, 'authority'>;
}): DaemonFeedbackWorkOwnerResolver {
  const readers = createW5RecordImageReaders({
    root: () => join(deps.dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  });
  const manifests = readers.manifest();

  const accountConfirmedNoOrganizations = async (): Promise<boolean> => {
    if (!deps.cloudAccount) return false;
    try {
      const read = await deps.cloudAccount.authority.read();
      if (read.kind !== 'ok' || read.record === null) return false;
      const orgs = read.record.entry['organizations'];
      return Array.isArray(orgs) && orgs.length === 0;
    } catch {
      return false;
    }
  };

  return async (turn) => {
    const { projectId, worktreeId } = turn;
    if (projectId === undefined) return undefined;
    if (
      projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
      projectId === CODE_REVIEW_CHAT_PROJECT_ID
    ) {
      return undefined;
    }
    if (isBotProjectId(projectId)) {
      return serializeWorkspaceContext({ kind: 'personal' });
    }
    if (projectId === PIPELINE_EDITOR_PROJECT_ID) {
      if (!worktreeId) {
        return serializeWorkspaceContext({ kind: 'personal' });
      }
      // Workflow assistant scopes (`wf-*`) carry their own pinned owner; omit
      // rather than guess while non-workflow pipeline editor targets are Personal.
      return worktreeId.startsWith('wf-')
        ? undefined
        : serializeWorkspaceContext({ kind: 'personal' });
    }
    if (projectId === STANDALONE_CHAT_PROJECT_ID && !worktreeId) {
      return serializeWorkspaceContext({ kind: 'personal' });
    }
    let workspaceId: string | undefined;
    if (projectId === STANDALONE_CHAT_PROJECT_ID) {
      if (!worktreeId) return undefined;
      workspaceId = await resolveLegacyCoworkWorkspaceId(
        deps.dataRoot,
        worktreeId,
      );
    } else {
      workspaceId = projectId;
    }
    if (!workspaceId) return undefined;
    try {
      const read = await manifests.read(workspaceId);
      if (read.authority !== 'ok') return undefined;
      const classified = classifyPersistedWorkspaceOwner(read.document.owner);
      if (classified.kind === 'organization') {
        return serializeWorkspaceContext({
          kind: 'organization',
          organizationId: classified.owner.organizationId,
        });
      }
      if (classified.kind !== 'personal') {
        return undefined;
      }
      const workspaceType = read.document['type'];
      if (workspaceType === 'multi-repo' || workspaceType === 'cowork') {
        return serializeWorkspaceContext({ kind: 'personal' });
      }
      if (workspaceType !== 'single-repo') {
        return undefined;
      }
      // Personal single-repo workspaces can be linked to an organization.
      if (deps.workspaceContext) {
        const snapshot = await deps.workspaceContext.get();
        if (snapshot.accountEpoch > 0) {
          if (snapshot.organizations.length === 0) {
            return serializeWorkspaceContext({ kind: 'personal' });
          }
          if (!deps.listOrgProjectLinks) return undefined;
          // Inspect links across every organization the account belongs to so
          // navigating between organizations (or back to Personal) never sends
          // an explicit `personal` claim that would clear a captured
          // organization's attribution on re-rate.
          const linkedOrgIds: string[] = [];
          for (const org of snapshot.organizations) {
            const links = await deps.listOrgProjectLinks({
              organizationId: org.id,
            });
            if (links.status !== 'resolved') return undefined;
            if (
              links.links.some(
                (link) => link.personalWorkspaceId === workspaceId,
              )
            ) {
              linkedOrgIds.push(org.id);
            }
          }
          if (linkedOrgIds.length === 0) {
            return serializeWorkspaceContext({ kind: 'personal' });
          }
          if (
            linkedOrgIds.length === 1 &&
            snapshot.context.kind === 'organization' &&
            linkedOrgIds[0] === snapshot.context.organizationId
          ) {
            return serializeWorkspaceContext({
              kind: 'organization',
              organizationId: linkedOrgIds[0],
            });
          }
          // Linked to another organization than the active context, or linked
          // to multiple organizations: omit so the server preserves any
          // existing organization attribution without guessing.
          return undefined;
        }
      }
      // Context not synced yet (or standalone daemon): only claim `personal`
      // when custody confirms the signed-in account has no organizations.
      return (await accountConfirmedNoOrganizations())
        ? serializeWorkspaceContext({ kind: 'personal' })
        : undefined;
    } catch {
      return undefined;
    }
  };
}

export function createDaemonFeedbackModule(
  options: DaemonFeedbackModuleOptions,
): DaemonFeedbackModule {
  const { cloudAccount, cloud } = options;
  const isLocalOnly = (): boolean =>
    typeof options.localOnly === 'function'
      ? options.localOnly()
      : options.localOnly;
  const outbox = createDaemonTurnFeedbackOutbox({
    dataRoot: options.dataRoot,
    platform: options.platform,
    ...(options.ownership ? { ownership: options.ownership } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.onOutboxWriteError
      ? { onWriteError: options.onOutboxWriteError }
      : {}),
  });
  const resolveWorkOwner =
    options.resolveWorkOwner ??
    createW5FeedbackWorkOwnerResolver({
      dataRoot: options.dataRoot,
      ...(options.workspaceContext
        ? { workspaceContext: options.workspaceContext }
        : {}),
      ...(options.listOrgProjectLinks
        ? { listOrgProjectLinks: options.listOrgProjectLinks }
        : {}),
      ...(cloudAccount ? { cloudAccount } : {}),
    });

  let disposed = false;
  let drainClosed = false;
  let activeFlush: Promise<void> | null = null;
  let flushQueued = false;
  let shutdownController = new AbortController();

  const accountId = async (): Promise<string | undefined> => {
    if (!cloudAccount) return undefined;
    try {
      const read = await cloudAccount.authority.read();
      if (
        read.kind !== 'ok' ||
        read.record === null ||
        isGuestCloudAccount(read.record)
      ) {
        return undefined;
      }
      return read.record.accountId ?? undefined;
    } catch {
      return undefined;
    }
  };

  const submitMemoryFeedback = async (
    request: CoreFeedbackMemoryRequest,
  ): Promise<{
    recorded: boolean;
    feedback?: { rating?: string; comment?: string; createdAt?: string };
  }> => {
    if (isLocalOnly() || !cloud || !cloudAccount) return { recorded: false };
    try {
      const normalizedOrg = normalizeOrganizationExternalId(
        request.organizationExternalId,
      );
      if (
        normalizedOrg === null ||
        normalizedOrg !== request.organizationExternalId
      ) {
        return { recorded: false };
      }
      const read = await cloudAccount.authority.read();
      if (
        read.kind !== 'ok' ||
        read.record === null ||
        !hasCloudAccountCredential(read.record) ||
        read.sessionExpired ||
        isGuestCloudAccount(read.record)
      ) {
        return { recorded: false };
      }
      const capabilities = stringList(read.record.entry['capabilities']);
      if (!capabilities.includes(MEMORY_SEARCH_CAPABILITY)) {
        return { recorded: false };
      }
      const allowedOrgs = normalizedOrgList(
        read.record.entry['memorySearchOrganizationExternalIds'],
      );
      if (!allowedOrgs.includes(normalizedOrg)) {
        return { recorded: false };
      }
      if (isOrgTeamsLapsed(read.record.orgBillingStates, normalizedOrg)) {
        return { recorded: false };
      }
      const result = await cloudAccount.requests.request({
        audience: {
          operation: 'core.feedback.submit',
          key: randomUUID(),
        },
        method: 'POST',
        path: `/api/v1/${cloud.apiNamespace}/memory/feedback`,
        body: {
          organizationExternalId: request.organizationExternalId,
          searchId: request.searchId,
          factId: request.factId,
          ...(request.rating === undefined ? {} : { rating: request.rating }),
          ...(request.comment === undefined
            ? {}
            : { comment: request.comment }),
        },
        expectedCredentialGeneration: read.credentialGeneration,
        timeoutMs: MEMORY_FEEDBACK_TIMEOUT_MS,
      });
      if (
        result.kind !== 'response' ||
        result.status < 200 ||
        result.status >= 300 ||
        !isRecord(result.body)
      ) {
        return { recorded: false };
      }
      // Verify custody did not switch accounts or expire while the request was
      // in flight so a duplicate-submission reply never discloses the prior
      // account's saved comment to a replacement account.
      const after = await cloudAccount.authority.read();
      if (
        after.kind !== 'ok' ||
        after.record === null ||
        after.sessionExpired ||
        after.credentialGeneration !== read.credentialGeneration ||
        after.record.accountId !== read.record.accountId
      ) {
        return { recorded: false };
      }
      const bodyFeedback = result.body['feedback'];
      const feedback = isRecord(bodyFeedback)
        ? {
            ...(typeof bodyFeedback['rating'] === 'string'
              ? { rating: bodyFeedback['rating'] }
              : {}),
            ...(typeof bodyFeedback['comment'] === 'string'
              ? { comment: bodyFeedback['comment'] }
              : {}),
            ...(typeof bodyFeedback['createdAt'] === 'string'
              ? { createdAt: bodyFeedback['createdAt'] }
              : {}),
          }
        : undefined;
      return {
        recorded: result.body['recorded'] === true,
        ...(feedback !== undefined ? { feedback } : {}),
      };
    } catch {
      return { recorded: false };
    }
  };

  const host: CoreFeedbackHost = {
    localOnly: isLocalOnly,
    appVersion: () =>
      options.buildVersion.length > 0 ? options.buildVersion : undefined,
    accountId,
    workOwner: async (turn) => {
      if (turn.projectId === undefined) return undefined;
      try {
        return await resolveWorkOwner(turn);
      } catch {
        return undefined;
      }
    },
    cloud: async (path, init) => {
      if (isLocalOnly()) throw new DaemonFeedbackCloudError('local-only');
      if (disposed) {
        throw new DaemonFeedbackCloudError('refused', undefined, 'revoked');
      }
      if (!cloudAccount || !cloud) {
        throw new DaemonFeedbackCloudError('refused', undefined, 'inactive');
      }
      const before = await cloudAccount.authority.read();
      if (
        before.kind !== 'ok' ||
        before.record === null ||
        !hasCloudAccountCredential(before.record) ||
        before.sessionExpired
      ) {
        throw new DaemonFeedbackCloudError(
          'refused',
          undefined,
          before.kind === 'ok' && before.sessionExpired
            ? 'rejected'
            : 'signed_out',
        );
      }
      if (
        init.expectedAccountId !== undefined &&
        before.record.accountId !== init.expectedAccountId
      ) {
        throw new DaemonFeedbackCloudError(
          'refused',
          undefined,
          'account_mismatch',
        );
      }
      const result = await cloudAccount.requests.request({
        audience: {
          operation: 'core.feedback',
          key: randomUUID(),
        },
        method: init.method,
        path,
        ...(init.body === undefined ? {} : { body: init.body }),
        ...(init.workOwner === undefined
          ? {}
          : { headers: { [AI_CREDITS_WORK_OWNER_HEADER]: init.workOwner } }),
        expectedCredentialGeneration: before.credentialGeneration,
        ...(init.expectedAccountId === undefined
          ? {}
          : { expectedAccountId: init.expectedAccountId }),
        timeoutMs: TURN_FEEDBACK_TIMEOUT_MS,
        ...(init.signal === undefined ? {} : { signal: init.signal }),
      });
      if (result.kind === 'response') {
        if (result.status >= 200 && result.status < 300) {
          if (init.method === 'GET') {
            // Re-check custody after GET so delayed rows from a prior account
            // never surface after an account switch or sign-out.
            const after = await cloudAccount.authority.read();
            if (
              after.kind !== 'ok' ||
              after.record === null ||
              after.sessionExpired ||
              after.credentialGeneration !== before.credentialGeneration ||
              after.record.accountId !== before.record.accountId
            ) {
              return { feedback: [] };
            }
          }
          return result.body;
        }
        throw new DaemonFeedbackCloudError('http', result.status);
      }
      throw new DaemonFeedbackCloudError('refused', undefined, result.reason);
    },
    retryable: isRetryableFeedbackError,
    gone: isGoneFeedbackError,
    outbox: {
      read: () => outbox.read(),
      enqueue: (entry) =>
        disposed ? Promise.resolve() : outbox.enqueue(entry),
      amend: (detail) =>
        disposed ? Promise.resolve(false) : outbox.amend(detail),
      remove: (clientUserMessageId, id) =>
        disposed ? Promise.resolve() : outbox.remove(clientUserMessageId, id),
      removeBatch: (ids) =>
        drainClosed ? Promise.resolve() : outbox.removeBatch(ids),
    },
    listReplyBytes: options.listReplyBytes ?? DAEMON_FEEDBACK_LIST_REPLY_BYTES,
    submitMemoryFeedback,
  };

  const handlers = createCoreFeedbackHandlers(host);

  const flush = (): Promise<void> => {
    if (
      disposed ||
      shutdownController.signal.aborted ||
      isLocalOnly() ||
      !cloudAccount ||
      !cloud
    ) {
      return Promise.resolve();
    }
    if (activeFlush) return activeFlush;
    const signal = shutdownController.signal;
    const run = handlers.flush(signal).finally(() => {
      if (activeFlush === run) activeFlush = null;
      if (flushQueued && !disposed && !signal.aborted && !isLocalOnly()) {
        flushQueued = false;
        void flush().catch(() => undefined);
      }
    });
    activeFlush = run;
    return run;
  };

  const triggerFlush = (): void => {
    if (
      disposed ||
      shutdownController.signal.aborted ||
      isLocalOnly() ||
      !cloudAccount ||
      !cloud
    ) {
      return;
    }
    if (activeFlush) {
      flushQueued = true;
      return;
    }
    void flush().catch(() => undefined);
  };

  const module = defineRuntimeModule({
    name: 'core.feedback',
    plane: 'core',
    definitions: {
      queries: CORE_FEEDBACK_QUERY_DEFINITIONS,
      instructions: CORE_FEEDBACK_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.feedback.turn.list': (params, context) =>
          handlers.queries['core.feedback.turn.list'](params, context),
      },
      instructions: {
        'core.feedback.turn.rate': (params, context) =>
          handlers.instructions['core.feedback.turn.rate'](params, context),
        'core.feedback.turn.update': (params, context) =>
          handlers.instructions['core.feedback.turn.update'](params, context),
        'core.feedback.turn.delete': (params, context) =>
          handlers.instructions['core.feedback.turn.delete'](params, context),
        'core.feedback.submit': (params, context) =>
          handlers.instructions['core.feedback.submit'](params, context),
      },
      streams: {},
    },
    services: [
      {
        name: 'core.feedback.outbox',
        plane: 'core',
        start: (): void => {
          disposed = false;
          drainClosed = false;
          shutdownController = new AbortController();
          // Non-blocking startup flush for ratings queued before restart.
          void flush().catch(() => undefined);
        },
        stop: {
          3: async (): Promise<void> => {
            disposed = true;
            flushQueued = false;
            shutdownController.abort();
            const inflight = activeFlush;
            if (inflight) {
              await inflight.catch(() => undefined);
            }
            await outbox.drain();
            drainClosed = true;
          },
        },
      },
    ],
  });

  return { module, flush, triggerFlush, outbox };
}
