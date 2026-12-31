import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type CanopyDispatcherInstructionHandlerMap,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type { CloudCopyConsent } from '@canopy/core-runtime/node/catalog/skill-store/cloud-copy-consents';
import type {
  MaterializeSkillPackageInput,
  MaterializeSkillPackageResult,
} from '@canopy/core-runtime/node/catalog/skill-store/package-materializer';
import type { SkillInstallOutcome } from '@canopy/core-runtime/node/catalog/skill-store/skill-service';
import type {
  SaveCustomSkillRequest,
  SkillUpdateProgress,
  WriteRawSkillRequest,
} from '@canopy/desktop-shared/types/skills';
import type { IPCResultWithAppError } from '@canopy/execution-engine/types/pipeline';
import {
  CATALOG_GRANTS,
  CatalogSkillInstallReportingResultSchema,
  type CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CanopyJsonValue,
  type SkillHostReply,
  type SkillHostRequest,
} from '@canopy/protocol/canopy-core';
import type { ShareRemoteMetadata } from '@canopy/protocol/sharing';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  type ElectronDaemonSession,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { refreshInvocableInventoryAfterMutation } from '../plugins/invocable-inventory-service';
import {
  outsideSkillMutationTurn,
  runSkillMutation,
  skillMutationHeld,
} from '../skills/skill-mutations';
import {
  createSkillHostResponder,
  type SkillHostResponder,
} from '../skills/skill-host-responder';
import { skillLinkStamp } from '../skills/skill-link-log';
import {
  outsideSkillRemoveAdmission,
  runWithSkillRemoveAdmission,
  type SkillRemoveAdmission,
} from '../skills/skill-remove-admissions';
import { getDataDir, isSameDataRoot } from './paths';

function outsideSkillWriteCallerContext<T>(run: () => Promise<T>): Promise<T> {
  return outsideSkillRemoveAdmission(() => outsideSkillMutationTurn(run));
}

/**
 * Electron main's sole `<data>/skills` writer client on `core-daemon`
 * (CAN-9911). All skill store writes route over main's pinned proven peer on
 * macOS, Linux, and Windows (`win32: true`). No write falls back in process:
 * an unreachable or latched daemon, mismatched data root, or missing operation
 * fails closed with a typed unavailable error.
 */

export const DAEMON_SKILL_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const SKILL_WRITE_CLIENT_ID = 'electron-main:skill-write';
const SKILL_HOST_PEER_GRANT = 'core.catalog.skillHost.peer';
const SKILL_WRITE_CONSUMER = 'catalog_source_list';
const OP_HOST_REQUESTS = 'core.catalog.skillHost.requests' as const;
const OP_HOST_RESPOND = 'core.catalog.skillHost.respond' as const;

const owner = new AbortController();

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonSkillWrites(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    DAEMON_SKILL_WRITE_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

function unavailableError(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.catalog.skillsUnavailable',
    message,
    retry: { kind: 'never' },
  });
}

function writeCaller(authorityId: string): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: SKILL_WRITE_CLIENT_ID,
    authorityId,
    interfaceKind: 'desktop',
    grants: [CATALOG_GRANTS.read, CATALOG_GRANTS.write, SKILL_HOST_PEER_GRANT],
  };
}

type SkillWriteSession = ElectronDaemonSession<ElectronDaemonClient>;

interface ActiveBridge {
  readonly session: SkillWriteSession;
  readonly responder: SkillHostResponder;
  readonly close: () => void;
}

let activeBridge: ActiveBridge | undefined;
let openingBridge: Promise<SkillWriteSession> | undefined;

function detachBridge(): void {
  const current = activeBridge;
  activeBridge = undefined;
  if (current) {
    current.responder.stop();
    current.close();
  }
}

export function resetDaemonSkillWriteBridgeForTests(): void {
  detachBridge();
  openingBridge = undefined;
}

async function acquireSession(operation: string): Promise<SkillWriteSession> {
  if (!selectDaemonSkillWrites()) {
    throw unavailableError(
      'The skill store service is unavailable on this host.',
    );
  }
  getElectronDaemonHealth().setConsumerEnabled(SKILL_WRITE_CONSUMER, true);
  let filesContext: { authorityId: string; canonicalDataRoot: string };
  try {
    filesContext = await getElectronDaemonFilesContext();
  } catch {
    throw unavailableError('The skill store service could not be reached.');
  }
  const expectedRoot = getDataDir();
  if (!(await isSameDataRoot(filesContext.canonicalDataRoot, expectedRoot))) {
    throw unavailableError(
      'The skill store service is bound to a different data directory.',
    );
  }
  let session: SkillWriteSession;
  try {
    session = await getElectronDaemonConnections().get(
      writeCaller(filesContext.authorityId),
      owner.signal,
    );
  } catch {
    throw unavailableError('The skill store service could not be reached.');
  }
  const manifest = session.client.manifest;
  if (
    !manifest.has('operations', operation) ||
    !manifest.has('streams', OP_HOST_REQUESTS) ||
    !manifest.has('operations', OP_HOST_RESPOND)
  ) {
    throw unavailableError(
      'The running skill store service does not offer this operation.',
    );
  }
  return session;
}

async function ensureBridge(operation: string): Promise<SkillWriteSession> {
  // A connection's socket callbacks keep the async context it was opened in.
  const session = await outsideSkillWriteCallerContext(() =>
    acquireSession(operation),
  );
  if (
    activeBridge &&
    activeBridge.session === session &&
    !session.signal.aborted &&
    !session.client.signal.aborted
  ) {
    return session;
  }
  if (openingBridge) {
    const pending = await openingBridge;
    if (
      activeBridge &&
      activeBridge.session === pending &&
      !pending.signal.aborted &&
      !pending.client.signal.aborted
    ) {
      return pending;
    }
  }
  // Opened outside any caller's remove admission or mutation turn: the
  // pinned connection's responder callbacks inherit this async context for
  // its whole life, and must never carry the first caller's admission.
  const open = outsideSkillWriteCallerContext(
    async (): Promise<SkillWriteSession> => {
      detachBridge();
      const responder = createSkillHostResponder();
      const handle = await session.client.openStream(OP_HOST_REQUESTS, {
        cursor: null,
      });
      if (session.signal.aborted || session.client.signal.aborted) {
        responder.stop();
        handle.close();
        throw unavailableError(
          'The skill host connection closed while opening.',
        );
      }
      // `session.client` throws once `session.signal` has aborted
      // (electron-daemon-connection). close() runs inside that abort, so
      // the client signal is captured while the session is still live.
      const clientSignal = session.client.signal;
      const onAbort = (): void => {
        if (activeBridge?.session === session) detachBridge();
      };
      session.signal.addEventListener('abort', onAbort, { once: true });
      clientSignal.addEventListener('abort', onAbort, { once: true });
      // A frame the stream delivers while it attaches (onFrame drains a
      // buffer synchronously) is held until the bridge is in place; an end
      // among them means the stream is already gone, so no dead bridge is
      // ever cached.
      let attached = false;
      let endedWhileAttaching = false;
      const held: SkillHostRequest[] = [];
      const serve = (request: SkillHostRequest): void => {
        void responder.handle(
          request,
          async (reply: SkillHostReply, deadlineAtMs: number) => {
            if (session.signal.aborted || session.client.signal.aborted) return;
            await session.client.instruction(
              OP_HOST_RESPOND,
              {
                reply,
                _meta: { deadlineAt: new Date(deadlineAtMs).toISOString() },
              },
              { signal: session.client.signal },
            );
          },
        );
      };
      const unsubscribe = handle.onFrame((frame) => {
        if (!attached) {
          if (frame.kind === 'end') endedWhileAttaching = true;
          else held.push(frame.item);
          return;
        }
        if (activeBridge?.session !== session) return;
        if (frame.kind === 'end') {
          detachBridge();
          return;
        }
        serve(frame.item);
      });
      const close = (): void => {
        session.signal.removeEventListener('abort', onAbort);
        clientSignal.removeEventListener('abort', onAbort);
        unsubscribe();
        handle.close();
      };
      if (endedWhileAttaching) {
        responder.stop();
        close();
        throw unavailableError(
          'The skill host connection closed while opening.',
        );
      }
      activeBridge = { session, responder, close };
      attached = true;
      for (const request of held.splice(0)) serve(request);
      return session;
    },
  );
  openingBridge = open;
  try {
    return await open;
  } finally {
    if (openingBridge === open) openingBridge = undefined;
  }
}

function toOperationError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof CanopyClientError) {
    return new CanopyOperationError(error.payload, error);
  }
  const message =
    error instanceof Error ? error.message : 'The skill write failed.';
  return unavailableError(message);
}

/*
 * Electron main sends every `<data>/skills` write, so its own skill mutation
 * queue orders them as the in-process writer did: a package install's
 * receipt finalization, which runs in main after the daemon publishes, never
 * interleaves with a remove or another write main sends meanwhile. A caller
 * already inside its turn (a package install, a collection write) goes
 * straight through; the update check (long, GitHub reads) is not queued.
 */
const UNQUEUED_OPERATIONS: ReadonlySet<string> = new Set([
  'core.catalog.skill.updates.check',
]);

function callDaemonWrite<T>(
  operation: string,
  run: (session: SkillWriteSession) => Promise<T>,
): Promise<T> {
  if (UNQUEUED_OPERATIONS.has(operation) || skillMutationHeld())
    return callDaemonWriteNow(operation, run);
  return runSkillMutation(() => callDaemonWriteNow(operation, run));
}

async function callDaemonWriteNow<T>(
  operation: string,
  run: (session: SkillWriteSession) => Promise<T>,
): Promise<T> {
  const session = await ensureBridge(operation);
  try {
    return await run(session);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason) {
      detachBridge();
    }
    throw toOperationError(error);
  }
}

const keyedMeta = (
  prefix: string,
  key?: string,
): { idempotencyKey: string } => ({
  idempotencyKey: key ?? `${prefix}:${randomUUID()}`,
});

type SkillWriteHandlers = CanopyDispatcherInstructionHandlerMap<
  typeof CORE_CATALOG_SKILL_INSTRUCTION_DEFINITIONS
>;

/**
 * Wraps the five catalog skill write instructions for `core-catalog-adapter.ts`.
 * Routes every call fail-closed to `core-daemon` on all platforms (`win32: true`).
 */
/**
 * Once the request is about to go to the daemon its effects may land, so
 * the outer instruction is marked dispatched: a later deadline or error is
 * then reported as outcome-unknown, never as "nothing changed".
 */
function sent(
  context: { readonly markDispatched?: () => void },
  session: SkillWriteSession,
): SkillWriteSession {
  context.markDispatched?.();
  return session;
}

/**
 * The outer call's deadline travels to the daemon, which aborts its own work
 * at it (an abandoned client reply alone does not stop the daemon).
 */
function withCallerDeadline<P extends { readonly _meta?: object }>(
  params: P,
  context: { readonly metadata: { readonly deadlineAt?: string } },
): P {
  const deadlineAt = context.metadata.deadlineAt;
  if (!deadlineAt || (params._meta && 'deadlineAt' in params._meta))
    return params;
  return { ...params, _meta: { ...params._meta, deadlineAt } };
}

export function createDaemonSkillCatalogWriteHandlers(): SkillWriteHandlers {
  return {
    'core.catalog.skill.install': async (params, context) => {
      const result = await callDaemonWrite(
        'core.catalog.skill.install',
        (session) =>
          sent(context, session).client.instruction(
            'core.catalog.skill.install',
            withCallerDeadline(params, context),
            {
              signal: context.signal,
            },
          ),
      );
      refreshInvocableInventoryAfterMutation('core.catalog.skill.install');
      return result;
    },
    'core.catalog.skill.update': async (params, context) => {
      const result = await callDaemonWrite(
        'core.catalog.skill.update',
        (session) =>
          sent(context, session).client.instruction(
            'core.catalog.skill.update',
            withCallerDeadline(params, context),
            {
              signal: context.signal,
            },
          ),
      );
      refreshInvocableInventoryAfterMutation('core.catalog.skill.update');
      return result;
    },
    'core.catalog.skill.remove': async (params, context) => {
      const { sourceId, skillName } = params.skill;
      // The daemon's prepareSkillUninstall callback binds to this admission,
      // keyed by this request so no other remove's callback can.
      const result = await runAdmittedSkillRemove(
        sourceId,
        skillName,
        { requestKey: params._meta.idempotencyKey },
        () =>
          callDaemonWrite('core.catalog.skill.remove', (session) =>
            sent(context, session).client.instruction(
              'core.catalog.skill.remove',
              withCallerDeadline(params, context),
              {
                signal: context.signal,
              },
            ),
          ),
      );
      refreshInvocableInventoryAfterMutation('core.catalog.skill.remove');
      return result;
    },
    'core.catalog.skill.custom.save': async (params, context) => {
      const result = await callDaemonWrite(
        'core.catalog.skill.custom.save',
        (session) =>
          sent(context, session).client.instruction(
            'core.catalog.skill.custom.save',
            withCallerDeadline(params, context),
            {
              signal: context.signal,
            },
          ),
      );
      refreshInvocableInventoryAfterMutation('core.catalog.skill.custom.save');
      return result;
    },
    'core.catalog.skill.updates.check': (params, context) =>
      callDaemonWrite('core.catalog.skill.updates.check', (session) =>
        sent(context, session).client.instruction(
          'core.catalog.skill.updates.check',
          withCallerDeadline(params, context),
          {
            signal: context.signal,
          },
        ),
      ),
  };
}

function toJsonValue(value: unknown): CanopyJsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toJsonValue);
  if (typeof value === 'object') {
    const out: Record<string, CanopyJsonValue> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = toJsonValue(v);
    }
    return out;
  }
  if (typeof value === 'bigint' || typeof value === 'symbol') {
    return value.toString();
  }
  return null;
}

function toJsonRecord(
  record: Record<string, unknown> | undefined,
): Record<string, CanopyJsonValue> | null {
  if (record === undefined) return null;
  const out: Record<string, CanopyJsonValue> = {};
  for (const [k, v] of Object.entries(record)) {
    if (v !== undefined) out[k] = toJsonValue(v);
  }
  return out;
}

export async function installSkillsInDaemon(
  source: string,
  skillNames: string[],
  abort?: {
    readonly signal?: AbortSignal;
    readonly beforeCommit?: () => void;
  },
): Promise<IPCResultWithAppError<void>> {
  try {
    await callDaemonWrite('core.catalog.skill.install', (session) =>
      session.client.instruction(
        'core.catalog.skill.install',
        {
          source,
          skillNames,
          _meta: keyedMeta('skill-install'),
        },
        abort?.signal ? { signal: abort.signal } : undefined,
      ),
    );
    refreshInvocableInventoryAfterMutation('skills:install');
    return { success: true };
  } catch (error) {
    const opError = toOperationError(error);
    return { success: false, error: opError.message };
  }
}

/**
 * The finished outcomes a partial install failure carries: the daemon sends
 * `{ reason: 'partial', outcomes }`, so only `outcomes` is parsed (strictly).
 */
export function partialInstallOutcomes(
  details: unknown,
): ReturnType<typeof CatalogSkillInstallReportingResultSchema.safeParse> {
  const outcomes: unknown =
    details !== null && typeof details === 'object' && !Array.isArray(details)
      ? Object.getOwnPropertyDescriptor(details, 'outcomes')?.value
      : undefined;
  return CatalogSkillInstallReportingResultSchema.safeParse({ outcomes });
}

export async function installSkillsReportingInDaemon(
  source: string,
  skillNames: readonly string[],
  options: { readonly keepExisting?: boolean } = {},
): Promise<IPCResultWithAppError<SkillInstallOutcome[]>> {
  try {
    const result = await callDaemonWrite(
      'core.catalog.skill.installReporting',
      (session) =>
        session.client.instruction('core.catalog.skill.installReporting', {
          source,
          skillNames: [...skillNames],
          keepExisting: options.keepExisting === true,
          _meta: keyedMeta('skill-install-reporting'),
        }),
    );
    refreshInvocableInventoryAfterMutation('skills:install');
    return { success: true, data: result.outcomes };
  } catch (error) {
    const opError = toOperationError(error);
    // CAN-9911: a failure part way keeps the outcomes of the skills it
    // finished, as the in-process installer reported them.
    const partial = partialInstallOutcomes(opError.payload.details);
    if (partial.success && partial.data.outcomes.length > 0) {
      refreshInvocableInventoryAfterMutation('skills:install');
      return {
        success: false,
        error: opError.message,
        data: partial.data.outcomes,
      };
    }
    return { success: false, error: opError.message };
  }
}

export async function updateSkillInDaemon(
  sourceId: string,
  skillName: string,
  abort?: {
    readonly signal?: AbortSignal;
    readonly beforeCommit?: () => void;
  },
): Promise<IPCResultWithAppError<void>> {
  try {
    await callDaemonWrite('core.catalog.skill.update', (session) =>
      session.client.instruction(
        'core.catalog.skill.update',
        {
          skill: { sourceId, skillName },
          _meta: keyedMeta('skill-update'),
        },
        abort?.signal ? { signal: abort.signal } : undefined,
      ),
    );
    refreshInvocableInventoryAfterMutation('skills:update');
    return { success: true };
  } catch (error) {
    const opError = toOperationError(error);
    return { success: false, error: opError.message };
  }
}

/**
 * Every remove the daemon performs calls back `prepareSkillUninstall`, which
 * the responder serves only for an active FIFO admission of that localId
 * (CAN-9911 S2a). Both remove entry points run their daemon call inside one.
 */
export function runAdmittedSkillRemove<T>(
  sourceId: string,
  skillName: string,
  admission: SkillRemoveAdmission,
  work: () => Promise<T>,
): Promise<T> {
  return runWithSkillRemoveAdmission(
    `${sourceId}/${skillName}`,
    admission,
    work,
  );
}

export async function removeSkillInDaemon(
  sourceId: string,
  skillName: string,
  context?: WorkspaceContext,
  recheck?: () => Promise<void>,
): Promise<IPCResultWithAppError<void>> {
  // CAN-9911: the admitted scope and its revalidation stay bound to this
  // remove; the daemon's pre-commit context callback runs them (responder).
  // A scoped remove of the same skill waits its turn (FIFO per localId).
  const meta = keyedMeta('skill-remove');
  return runAdmittedSkillRemove(
    sourceId,
    skillName,
    {
      ...(context && { context }),
      ...(recheck && { validateCurrent: recheck }),
      requestKey: meta.idempotencyKey,
    },
    async (): Promise<IPCResultWithAppError<void>> => {
      try {
        await recheck?.();
        await callDaemonWrite('core.catalog.skill.remove', (session) =>
          session.client.instruction('core.catalog.skill.remove', {
            skill: { sourceId, skillName },
            _meta: meta,
          }),
        );
        refreshInvocableInventoryAfterMutation('skills:remove');
        return { success: true };
      } catch (error) {
        const opError = toOperationError(error);
        return { success: false, error: opError.message };
      }
    },
  );
}

export async function saveCustomSkillInDaemon(
  payload: SaveCustomSkillRequest,
): Promise<IPCResultWithAppError<{ name: string }>> {
  try {
    const result = await callDaemonWrite(
      'core.catalog.skill.custom.save',
      (session) =>
        session.client.instruction('core.catalog.skill.custom.save', {
          name: payload.name ?? '',
          originalName: payload.originalName ?? null,
          description: payload.description ?? '',
          body: payload.body ?? '',
          extraMetadata: payload.extraMetadata ?? null,
          preservedMetadata: toJsonRecord(payload.preservedMetadata),
          files: payload.files
            ? payload.files.map((file) => ({
                path: file.path,
                content: file.content ?? null,
              }))
            : null,
          _meta: keyedMeta('skill-custom-save'),
        }),
    );
    refreshInvocableInventoryAfterMutation('skills:save-custom');
    return { success: true, data: { name: result.skillName } };
  } catch (error) {
    const opError = toOperationError(error);
    return { success: false, error: opError.message };
  }
}

export async function checkSkillUpdatesInDaemon(
  onProgress?: (progress: SkillUpdateProgress) => void,
  abort?: {
    readonly signal?: AbortSignal;
    readonly beforeCommit?: () => void;
  },
): Promise<IPCResultWithAppError<Record<string, boolean>>> {
  void onProgress;
  try {
    const result = await callDaemonWrite(
      'core.catalog.skill.updates.check',
      (session) =>
        session.client.instruction(
          'core.catalog.skill.updates.check',
          {
            _meta: keyedMeta('skill-updates-check'),
          },
          abort?.signal ? { signal: abort.signal } : undefined,
        ),
    );
    const map: Record<string, boolean> = {};
    for (const row of result.updates) {
      map[`${row.sourceId}/${row.skillName}`] = row.updateAvailable;
    }
    return { success: true, data: map };
  } catch (error) {
    const opError = toOperationError(error);
    return { success: false, error: opError.message };
  }
}

/*
 * CAN-9911: the daemon types a raw write's refusal in `details.reason`; the
 * `skills:write-raw` callers (shared import's recovery, the catalog host's
 * refusal check) read main's established message text. The allowlisted
 * reasons are projected back into that text; the payload is otherwise kept.
 */
const RAW_WRITE_REASONS: ReadonlySet<string> = new Set([
  'replacement-unsupported',
  'invalid-replacement',
  'review-required',
  'missing-copy',
  'local-conflict',
  'source-conflict',
  'recovery-required',
]);
const RAW_CONTEXT_MESSAGES: Readonly<Record<string, string>> = {
  'access-removed': 'Skill unavailable (access-removed)',
  'context-mismatch': 'Skill unavailable (context-mismatch)',
  'scoped-share':
    'This skill belongs to a team or organization. Open it from there to install it.',
};

function rawWriteRefusal(error: unknown): unknown {
  if (
    !(
      error instanceof CanopyOperationError ||
      error instanceof CanopyClientError
    )
  )
    return error;
  const payload = error.payload;
  const details = payload.details;
  const reason =
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    typeof details.reason === 'string'
      ? details.reason
      : undefined;
  if (reason === undefined) return error;
  const message = RAW_WRITE_REASONS.has(reason)
    ? `Skill unavailable (${reason}). ${payload.message}`
    : Object.prototype.hasOwnProperty.call(RAW_CONTEXT_MESSAGES, reason)
      ? RAW_CONTEXT_MESSAGES[reason]
      : undefined;
  return message === undefined
    ? error
    : new CanopyOperationError({ ...payload, message }, error);
}

export async function writeRawSkillInDaemon(
  input: WriteRawSkillRequest,
): Promise<{
  skillId: string;
  skillName: string;
  subscriptionWarning?: 'subscription-update-failed';
}> {
  const result = await callDaemonWrite(
    'core.catalog.skill.raw.write',
    (session) =>
      session.client.instruction('core.catalog.skill.raw.write', {
        skillName: input.skillName,
        rawSkill: input.rawSkill,
        sourceRemoteId: input.sourceRemoteId ?? null,
        publicShare: input.publicShare
          ? {
              externalId: input.publicShare.externalId,
              contentHash: input.publicShare.contentHash,
              collection: input.publicShare.collection ?? null,
            }
          : null,
        inCollection: input.inCollection === true,
        replaceInstalled: input.replaceInstalled
          ? {
              skillName: input.replaceInstalled.skillName,
              expectedLocalContentHash:
                input.replaceInstalled.expectedLocalContentHash,
              expectedSourceContentHash:
                input.replaceInstalled.expectedSourceContentHash,
              expectedSourcePackageDigest:
                input.replaceInstalled.expectedSourcePackageDigest ?? null,
            }
          : null,
        _meta: keyedMeta('skill-raw-write'),
      }),
  ).catch((error: unknown) => {
    throw rawWriteRefusal(error);
  });
  refreshInvocableInventoryAfterMutation('skills:write-raw');
  return {
    skillId: result.skillId,
    skillName: result.skillName,
    ...(result.subscriptionWarning !== null
      ? { subscriptionWarning: result.subscriptionWarning }
      : {}),
  };
}

export async function writeDirectRawSkillInDaemon(
  input: WriteRawSkillRequest,
): Promise<{ skillId: string; skillName: string }> {
  const result = await callDaemonWrite(
    'core.catalog.skill.raw.write',
    (session) =>
      session.client.instruction('core.catalog.skill.raw.write', {
        skillName: input.skillName,
        rawSkill: input.rawSkill,
        sourceRemoteId: null,
        publicShare: null,
        inCollection: false,
        directLocal: true,
        replaceInstalled: null,
        _meta: keyedMeta('skill-raw-direct-write'),
      }),
  ).catch((error: unknown) => {
    throw rawWriteRefusal(error);
  });
  refreshInvocableInventoryAfterMutation('skills:write-raw');
  return {
    skillId: result.skillId,
    skillName: result.skillName,
  };
}

export async function writeSkillRemoteMetadataInDaemon(
  localId: string,
  remote: ShareRemoteMetadata,
  // CAN-9911: the host-clock stamp read before the skill was (link log).
  linkSince = skillLinkStamp(),
  options: { replaceOnly?: boolean } = {},
): Promise<void> {
  await callDaemonWrite('core.catalog.skill.remoteMetadata.write', (session) =>
    session.client.instruction('core.catalog.skill.remoteMetadata.write', {
      localId,
      remote: {
        accountId: remote.accountId ?? null,
        remoteId: remote.remoteId,
        contentHash: remote.contentHash,
        shareScope: remote.shareScope,
        sharedAt: remote.sharedAt,
        publicLink: remote.publicLink ?? null,
        ownerName: remote.ownerName ?? null,
      },
      linkSince: Math.max(0, Math.trunc(linkSince)),
      replaceOnly: options.replaceOnly === true,
      _meta: keyedMeta('skill-remote-write'),
    }),
  );
}

export async function clearSkillRemoteMetadataByRemoteIdInDaemon(
  remoteId: string,
): Promise<number> {
  const result = await callDaemonWrite(
    'core.catalog.skill.remoteMetadata.clear',
    (session) =>
      session.client.instruction('core.catalog.skill.remoteMetadata.clear', {
        remoteId,
        _meta: keyedMeta('skill-remote-clear'),
      }),
  );
  return result.cleared;
}

export async function setCloudCopyConsentInDaemon(
  localId: string,
  consent: CloudCopyConsent,
): Promise<void> {
  await callDaemonWrite('core.catalog.skill.cloudConsent.set', (session) =>
    session.client.instruction('core.catalog.skill.cloudConsent.set', {
      localId,
      consent: {
        accountId: consent.accountId,
        remoteId: consent.remoteId,
        keepInStep: consent.keepInStep,
        consentedAt: consent.consentedAt,
        selectedOptionalResourceIds: [...consent.selectedOptionalResourceIds],
        files: [...consent.files],
        withheld: [...consent.withheld],
        audience: consent.audience ?? null,
        sourceFingerprint: consent.sourceFingerprint ?? null,
      },
      _meta: keyedMeta('skill-consent-set'),
    }),
  );
}

export async function clearCloudCopyConsentInDaemon(
  remoteId: string,
): Promise<void> {
  await callDaemonWrite('core.catalog.skill.cloudConsent.clear', (session) =>
    session.client.instruction('core.catalog.skill.cloudConsent.clear', {
      remoteId,
      _meta: keyedMeta('skill-consent-clear'),
    }),
  );
}

export async function writeOrgSkillCopyInDaemon(
  organizationId: string,
  skillName: string,
  rawSkill: string,
): Promise<void> {
  await callDaemonWrite('core.catalog.skill.orgCopy.write', (session) =>
    session.client.instruction('core.catalog.skill.orgCopy.write', {
      organizationId,
      skillName,
      rawSkill,
      _meta: keyedMeta('skill-org-copy-write'),
    }),
  );
}

export async function removeOrgSkillCopyInDaemon(
  organizationId: string,
  skillName: string,
): Promise<void> {
  await callDaemonWrite('core.catalog.skill.orgCopy.remove', (session) =>
    session.client.instruction('core.catalog.skill.orgCopy.remove', {
      organizationId,
      skillName,
      _meta: keyedMeta('skill-org-copy-remove'),
    }),
  );
}

export async function materializeSkillPackageInDaemon(
  input: Omit<
    MaterializeSkillPackageInput,
    'signal' | 'beforeCommit' | 'beforePublish' | 'checkLive'
  > & { readonly publishGateId: string | null },
  signal?: AbortSignal,
  deadlineAtMs?: number,
): Promise<MaterializeSkillPackageResult> {
  // A cancel before dispatch stops here; after dispatch the publish gate
  // (main's callback inside the daemon's commit window) checks it again.
  // Cancelling an already-sent instruction needs the shared control-plane
  // cancel, which is not on develop (documented gap, CAN-9911).
  return callDaemonWrite('core.catalog.skill.package.materialize', (session) =>
    session.client.instruction(
      'core.catalog.skill.package.materialize',
      {
        packageDigest: input.packageDigest,
        pipelineContentHash: input.pipelineContentHash,
        resources: input.resources.map((resource) => ({
          id: resource.id,
          kind: resource.kind,
          displayName: resource.displayName,
          tree: resource.tree
            ? {
                provider: resource.tree.provider,
                rootName: resource.tree.rootName,
                entries: resource.tree.entries.map((entry) => ({
                  path: entry.path,
                  sha256: entry.sha256,
                  mode: entry.mode,
                })),
              }
            : null,
        })),
        primarySkill: input.primarySkill
          ? {
              localName: input.primarySkill.localName,
              rootName: input.primarySkill.rootName,
            }
          : null,
        reusableIds: input.reusableIds ? [...input.reusableIds] : null,
        requireNoPendingUninstall: input.requireNoPendingUninstall,
        publishGateId: input.publishGateId,
        verifyStoredContext: input.verifyStoredContext,
        _meta: {
          ...keyedMeta('skill-package-materialize'),
          // The daemon aborts its copy at the caller's deadline and rolls back.
          ...(deadlineAtMs !== undefined &&
            Number.isFinite(deadlineAtMs) && {
              deadlineAt: new Date(deadlineAtMs).toISOString(),
            }),
        },
      },
      signal ? { signal } : undefined,
    ),
  );
}

export async function rollbackSkillPackageInDaemon(
  rollbackToken: string,
): Promise<boolean> {
  const result = await callDaemonWrite(
    'core.catalog.skill.package.rollback',
    (session) =>
      session.client.instruction('core.catalog.skill.package.rollback', {
        rollbackToken,
        _meta: keyedMeta('skill-package-rollback'),
      }),
  );
  return result.rolledBack;
}

export async function removeMaterializedSkillFolderInDaemon(
  localName: string,
  files: readonly { readonly path: string; readonly sha256: string }[],
): Promise<'removed' | 'kept' | 'missing'> {
  const result = await callDaemonWrite(
    'core.catalog.skill.package.removeFolder',
    (session) =>
      session.client.instruction('core.catalog.skill.package.removeFolder', {
        localName,
        files: files.map((file) => ({ path: file.path, sha256: file.sha256 })),
        _meta: keyedMeta('skill-package-remove-folder'),
      }),
  );
  return result.outcome;
}
