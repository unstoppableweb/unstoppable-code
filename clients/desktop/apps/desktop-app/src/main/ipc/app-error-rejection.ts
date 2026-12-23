import { isNativeError } from 'node:util/types';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { W5RecordOverloadedError } from '@canopy/core-runtime/node/w5/file-store';
import {
  RetiredChatScopeError,
  retiredChatScopeCopy,
} from '../lib/retired-chat-scope-guard';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { readCoworkFolderMissing } from '@canopy/protocol/canopy-core';
import { OrchestratorInstructionsConflictError } from '@canopy/protocol/remote-control/shell';
import { PAIRED_SESSION_REFRESH_RESOURCE } from '@canopy/protocol/remote-control';
import { SHARED_PLUGIN_PIN_UNAVAILABLE } from '@canopy/desktop-shared/lib/shared-import/port';
import { ACCOUNT_MCP_SIGN_IN_MESSAGE } from '@canopy/protocol/mcp-servers';
import {
  AppErrorDetailSchema,
  AppErrorSchema,
  classifyError,
  getAppErrorDefinition,
  createAppError,
  getAppErrorThrownType,
  isAppCancellation,
  isAppErrorCode,
  rememberAppErrorNativeFrames,
  normalizeAppErrorOperationFailure,
  readErrorClassification,
  remoteDisplayAppErrorCode,
  toAppError,
  type AppError,
  type AppErrorCode,
} from '@canopy/protocol/app-errors';
import { IPC_PRIVATE_CHANNELS } from './channel-policy';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import { classifySystemError } from '@canopy/desktop-shared/node/lib/app-error-classification';
import {
  allowlistedIpcOperationCode,
  IpcAppErrorRejection,
  safeLegacyErrorText,
  safeErrorProperty,
  type IpcOperationFailure,
} from '@canopy/desktop-shared/ipc/app-error-rejection';
import {
  IpcOperationFailureSchema,
  readIpcOperationDiagnostic,
  readIpcOperationFailure,
} from '@canopy/desktop-shared/ipc/operation-failure';
import { operationFailurePresentation } from '@canopy/protocol/app-errors/operation-codes';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  ORGANIZATION_WORK_UNSERVED_MESSAGE,
  UNKNOWN_SEND_OWNER_MESSAGE,
  CanopyErrorReferenceIdSchema,
} from '@canopy/protocol/canopy-core';
import {
  RpcClosedError,
  RpcRemoteError,
} from '../remote-control/transport/rpc-peer';
import { ProjectsReloadRequiredError } from '../lib/sidebar-save-errors';
import { W5DaemonHandoffError } from '../lib/w5-handoff-store';
import {
  isDaemonSelfCustodyHelperError,
  SELF_CUSTODY_HELPER_MESSAGE,
} from '../canopy-runtime/daemon-agent-custody';
import { ipcShowsRawErrorDetail } from './app-error-policy';
import { findInIpcErrorChain } from './error-chain';
import { carriedDaemonError } from '../canopy-runtime/daemon-error-carrier';
import { recordIpcRequestFailure } from './ipc-failure-diagnostics';
import { IpcReplyTooLargeError } from './ipc-reply-limit';
import { preservesLegacyErrorText } from './legacy-error-text-contracts';
import { logMainProcessWarn } from '../lib/main-process-logging';

const SAFE_FALLBACK =
  'Error: Something went wrong. Reload to get back to a working state.';

function ipcSource(channel: string): string {
  const source = `ipc:${channel}`;
  return !IPC_PRIVATE_CHANNELS.has(channel) &&
    source.length <= 128 &&
    /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(source)
    ? source
    : 'ipc';
}

const DEFECT_LOG_WINDOW_MS = 60_000;
const DEFECT_LOG_MAX_KEYS = 256;
const DEFECT_LOG_NAME_MAX_LENGTH = 64;
const defectLogState = new Map<
  string,
  { loggedAt: number; suppressed: number }
>();

/**
 * One `main.log` line per IPC defect (CAN-6895), so a bundle without telemetry
 * still names the failing channel. Only sanitized identity is written: never
 * the message, stack, legacy text or raw channel (CAN-7096). At most one line
 * per code, source and name each minute; the next line carries the count of
 * occurrences skipped in between.
 */
function logIpcDefect(error: AppError): void {
  try {
    const now = Date.now();
    if (error.kind !== 'defect') return;
    const name = error.detail.name?.slice(0, DEFECT_LOG_NAME_MAX_LENGTH);
    const key = `${error.code}|${error.source ?? ''}|${name ?? ''}`;
    const previous = defectLogState.get(key);
    if (previous && now - previous.loggedAt < DEFECT_LOG_WINDOW_MS) {
      previous.suppressed += 1;
      return;
    }
    if (!previous && defectLogState.size >= DEFECT_LOG_MAX_KEYS)
      defectLogState.clear();
    defectLogState.set(key, { loggedAt: now, suppressed: 0 });
    logMainProcessWarn('[ipc] handler failed', {
      referenceId: error.referenceId,
      code: error.code,
      source: error.source,
      name,
      errno: error.detail.errno,
      operationCode: error.detail.operationCode,
      suppressed: previous?.suppressed ?? 0,
    });
  } catch {
    /* Logging must never change the rejection. */
  }
}

/**
 * An MCP account write main sent without a definite answer (CAN-9913
 * 7.11ap): its code, and the fixed refresh-first copy stable shows for it.
 */
export const MCP_ACCOUNT_UNCERTAIN_WRITE = {
  code: 'core.catalog.mcpAccount.daemonUnavailable',
  copy: {
    title: 'The change may have completed.',
    description: 'Refresh to check before you try again.',
  },
} as const;

/**
 * An account MCP probe or tools discovery refused for login (CAN-10372's D1
 * refusal, by main or the daemon): its code, and the fixed login copy stable
 * shows for it. The catalog's `external.sign_in_required` copy says the login
 * expired, but the refusal also covers another account's login. Keyed on the
 * code, so an older daemon's message never reaches the copy.
 */
const MCP_ACCOUNT_SIGN_IN_REQUIRED = {
  code: 'core.catalog.mcpServer.accountSignInRequired',
  copy: { title: ACCOUNT_MCP_SIGN_IN_MESSAGE },
} as const;

/**
 * An Orchestrator (App Advisor) instructions or settings save main sent to
 * core-daemon without a definite answer (CAN-9910): fixed refresh-first copy
 * preserved through stable IPC presentation.
 */
export const APP_ADVISOR_UNCERTAIN_WRITE = {
  code: CANOPY_OUTCOME_UNKNOWN_CODE,
  copy: {
    title: 'The change may have completed.',
    description: 'Reload to check before you save again.',
  },
} as const;

/**
 * A worktree create main sent to core-daemon without a definite answer
 * (CAN-9912): fixed check-first copy preserved through stable IPC presentation
 * while main retains the submission's daemon idempotency key for replay.
 */
export const WORKTREE_CREATE_UNCERTAIN_WRITE = {
  code: 'core.worktree.create.outcomeUnknown',
  copy: {
    title: 'The worktree may have been created.',
    description: 'Check your worktrees before trying again.',
  },
} as const;

/**
 * A window's worktree repair main sent to core-daemon without a definite
 * answer (CAN-10428): fixed check-first copy, since the repair may have
 * landed and main keeps no key to replay it.
 */
export const WORKTREE_REPAIR_UNCERTAIN_WRITE = {
  code: 'core.worktree.repair.outcomeUnknown',
  copy: {
    title: 'The worktree may have been repaired.',
    description: 'Check the worktree before trying again.',
  },
} as const;

/**
 * A retired chat scope's fixed copy, when its own classification presents
 * the rejection: the catalog's input copy would ask the person to check what
 * they entered, and nothing they enter brings the scope back.
 */
function retiredScopeCopy(
  thrown: unknown,
  code: AppErrorCode,
): AppError['copy'] | undefined {
  if (code !== 'input.not_accepted') return undefined;
  const retired = findInIpcErrorChain(
    thrown,
    (value): value is RetiredChatScopeError =>
      value instanceof RetiredChatScopeError,
  );
  if (
    retired === undefined ||
    readErrorClassification(thrown) !== readErrorClassification(retired)
  )
    return undefined;
  return retiredChatScopeCopy(retired);
}

function custodyRefusalCopy(
  channel: string,
  thrown: unknown,
): AppError['copy'] | undefined {
  if (
    channel === IPC_CHANNELS.githubGenerateCommitMessages &&
    isDaemonSelfCustodyHelperError(thrown)
  )
    return { title: SELF_CUSTODY_HELPER_MESSAGE };
  if (
    channel === IPC_CHANNELS.chatSendMessage &&
    thrown instanceof CanopyOperationError &&
    thrown.payload.code === 'core.chat.turn.launch.refused' &&
    safeErrorProperty(thrown.payload.details, 'reason') ===
      'model_policy_unavailable'
  ) {
    if (
      safeErrorProperty(thrown.payload.details, 'organizationWorkUnserved') ===
      true
    )
      return { title: ORGANIZATION_WORK_UNSERVED_MESSAGE };
    if (safeErrorProperty(thrown.payload.details, 'sendOwnerUnknown') === true)
      return { title: UNKNOWN_SEND_OWNER_MESSAGE };
  }
  return undefined;
}

function legacyCopyText(copy: AppError['copy']): string {
  return `Error: ${copy.title}${copy.description ? ` ${copy.description}` : ''}`;
}

function wireError(
  error: AppError,
  raw: boolean,
  stableCopy: AppError['copy'],
): AppError {
  const detail = { ...error.detail };
  delete detail.stack;
  const stableOperationCode = allowlistedIpcOperationCode(
    error.detail.operationCode,
  );
  return AppErrorSchema.parse({
    ...error,
    copy: raw ? error.copy : stableCopy,
    detail: raw
      ? detail
      : {
          message: error.code,
          ...(stableOperationCode === undefined
            ? {}
            : { operationCode: stableOperationCode }),
        },
  });
}

/** Only a named W5 admission refusal qualifies on these read surfaces. */
function workspaceReadOverload(
  channel: string,
  thrown: unknown,
): W5RecordOverloadedError | undefined {
  if (
    channel !== IPC_CHANNELS.projectsLoad &&
    channel !== IPC_CHANNELS.desktopSessionSnapshot
  )
    return undefined;
  const cause =
    thrown instanceof CanopyOperationError ? thrown.runtimeCause : thrown;
  return cause instanceof W5RecordOverloadedError ? cause : undefined;
}

/**
 * A named, trusted refusal caused by an unavailable background service (Core),
 * on any channel (CAN-7137): the degraded W5 startup handoff, which only a
 * relaunch recovers, or a save whose window loaded while Core was unreachable.
 * The latter clears on the reload that follows recovery, but `projects:save`
 * rejections are only logged by the renderer, so it changes the local record,
 * never visible copy. Only these classes qualify; any other daemon failure
 * presents by its operation code (CAN-8603). The degraded store rejects every
 * call with one shared handoff error, so the match is read, never marked.
 */
function backgroundServiceRefusal(
  thrown: unknown,
): W5DaemonHandoffError | ProjectsReloadRequiredError | undefined {
  return findInIpcErrorChain(
    thrown,
    (value): value is W5DaemonHandoffError | ProjectsReloadRequiredError =>
      (value instanceof W5DaemonHandoffError && value.reason !== 'cancelled') ||
      value instanceof ProjectsReloadRequiredError,
  );
}

/**
 * Expected share-install refusals (CAN-10090): a closed list of fixed
 * sentences, each with its catalog code. Only the exact sentence qualifies, so
 * nothing a person typed is ever matched or echoed. On the daemon path only
 * the message crosses (`unwrapAgentSharingError`), so the sentence is the
 * refusal's identity here; a classification already on the value wins.
 */
const SHARE_INSTALL_REFUSALS: ReadonlyMap<string, AppErrorCode> = new Map([
  [SHARED_PLUGIN_PIN_UNAVAILABLE, 'external.shared_plugin_version_unavailable'],
]);

function shareInstallRefusal(thrown: unknown): AppErrorCode | undefined {
  if (!isNativeError(thrown) || readErrorClassification(thrown) !== undefined)
    return undefined;
  const message = safeErrorProperty(thrown, 'message');
  return typeof message === 'string'
    ? SHARE_INSTALL_REFUSALS.get(message)
    : undefined;
}

/**
 * A paired computer's advice on a failed call (CAN-8603): status and retry
 * only. Its code and effects never cross, so effects read as unknown, and
 * `after_refresh` advice, sent without its resource, names the paired
 * session's (CAN-8569 part 3b-1). A miss proves nothing.
 */
function remoteOperationFailure(
  thrown: unknown,
): IpcOperationFailure | undefined {
  if (!(thrown instanceof RpcRemoteError) || !thrown.operationFailure)
    return undefined;
  const { status, retry } = thrown.operationFailure;
  const parsed = IpcOperationFailureSchema.safeParse({
    status,
    // The session never carries the host's resource: a refresh rereads what
    // this window shows from that computer (CAN-8569 part 3b-1).
    retry:
      retry.kind === 'after_refresh'
        ? { ...retry, resource: PAIRED_SESSION_REFRESH_RESOURCE }
        : retry,
    effects: 'unknown',
  });
  return parsed.success ? parsed.data : undefined;
}

/**
 * This computer's code for a paired computer's app error code. The host's
 * background-service outage becomes the controller's own code (CAN-10254):
 * its Restart app would relaunch this computer, and its copy says "Restart
 * the app" without saying where.
 */
function controllerAppErrorCode(code: AppErrorCode): AppErrorCode {
  return code === 'external.background_service_unavailable'
    ? 'external.remote_background_service_unavailable'
    : code;
}

/** Rejection conversion must never replace an application failure with a
 * conversion failure or leak detail when stable policy cannot be evaluated. */
export function toIpcRejection(
  channel: string,
  thrown: unknown,
  synchronous = false,
): Error {
  let raw = false;
  try {
    raw = ipcShowsRawErrorDetail();
  } catch {
    /* Safe policy by default. */
  }
  const originalText = safeLegacyErrorText(thrown);
  let legacy = originalText;
  let operationFailure: IpcOperationFailure | undefined;
  try {
    if (synchronous && !(thrown instanceof Error))
      legacy = `Error: ${originalText}`;
    if (thrown instanceof IpcAppErrorRejection) return thrown;
    operationFailure =
      readIpcOperationFailure(thrown) ?? remoteOperationFailure(thrown);
    const missingFolder = readCoworkFolderMissing(thrown);
    if (missingFolder)
      return new IpcAppErrorRejection(
        missingFolder.message,
        undefined,
        thrown,
        operationFailure,
        missingFolder,
      );
    if (thrown instanceof RpcClosedError)
      return new IpcAppErrorRejection(
        'RpcClosedError: The connection to the other computer closed.',
        undefined,
        thrown,
      );
    // A paired window's call the other computer never answered (CAN-8536):
    // a code the renderer can tell apart from a refusal.
    if (
      channel === IPC_CHANNELS.remoteControlComputerInvoke &&
      thrown instanceof RpcRemoteError &&
      thrown.code === 'timeout'
    )
      return new IpcAppErrorRejection(
        legacy,
        createAppError('external.remote_request_timed_out', {
          source: ipcSource(channel),
        }),
        thrown,
        operationFailure,
      );
    // The host sent a code with catalog copy: report this computer's view of
    // it by code. Protocol codes (remote_*, timeout) are not app codes.
    let remoteError: AppError | undefined;
    if (thrown instanceof RpcRemoteError && isAppErrorCode(thrown.code)) {
      remoteError = createAppError(controllerAppErrorCode(thrown.code), {
        source: ipcSource(channel),
      });
      const hostReference = CanopyErrorReferenceIdSchema.safeParse(
        thrown.referenceId,
      );
      if (hostReference.success)
        remoteError = { ...remoteError, referenceId: hostReference.data };
      try {
        remoteError =
          reportMainAppError(remoteError, {
            thrownType: getAppErrorThrownType(thrown),
          })?.error ?? remoteError;
      } catch {
        /* Reporting is best effort. */
      }
      // A report merged with a matching one returns that one's reference;
      // this failure keeps the host's own (CAN-8606).
      if (hostReference.success)
        remoteError = { ...remoteError, referenceId: hostReference.data };
    }
    // Only codes safe to show here get this computer's copy (CAN-8365): a
    // code that acts here keeps the host's text, except the outage mapped
    // above. The recorded shape goes along, so the renderer doesn't record
    // it again.
    if (
      remoteError !== undefined &&
      remoteDisplayAppErrorCode(remoteError.code) !== undefined
    )
      return new IpcAppErrorRejection(
        legacy,
        remoteError,
        thrown,
        operationFailure,
      );
    // Raw-text privacy exceptions: cancellation is caller-owned, and remote
    // text has already passed the controlled host's own policy.
    if (
      thrown instanceof RpcRemoteError ||
      isAppCancellation(thrown) ||
      operationFailure?.status === 'cancelled' ||
      safeErrorProperty(thrown, 'name') === 'AbortError' ||
      safeErrorProperty(thrown, 'code') === 'ABORT_ERR' ||
      (safeErrorProperty(thrown, 'code') === 'cancelled' &&
        ['GitHubBrokerError', 'GitHubRequestError'].includes(
          String(safeErrorProperty(thrown, 'name')),
        ))
    )
      return new IpcAppErrorRejection(
        legacy,
        undefined,
        thrown,
        operationFailure,
      );
    // A daemon failure presents by its operation code, status, retry and
    // effects (CAN-8603), never its message or kind alone. A miss stays
    // `app.unexpected`, so no nested transport evidence can present it as a
    // generic Try again. A code-free failure main classified itself keeps
    // that marker, which a daemon's reply can't carry: such as a window's
    // call refused before anything reached a daemon it could not use, as the
    // service's retryable Try again (CAN-9913 7.11be).
    const overload = workspaceReadOverload(channel, thrown);
    const refusal = overload ? undefined : backgroundServiceRefusal(thrown);
    if (
      operationFailure &&
      !overload &&
      !refusal &&
      (operationFailure.code || !readErrorClassification(thrown))
    )
      classifyError(
        thrown,
        operationFailurePresentation(operationFailure)?.appErrorCode ??
          'app.unexpected',
      );
    // W5's error carries a `kind` and isn't an AppError payload. Project it
    // into the shared shape while retaining the original operation metadata.
    // A background-service refusal wins over any marker on the thrown value.
    const shareRefusal =
      operationFailure || overload || refusal
        ? undefined
        : shareInstallRefusal(thrown);
    const classified = overload
      ? classifyError(
          new Error(overload.message),
          'external.service_unavailable',
        )
      : shareRefusal
        ? classifyError(thrown, shareRefusal)
        : refusal
          ? classifyError(
              new Error('Background service unavailable'),
              'external.background_service_unavailable',
            )
          : thrown;
    const nativeError = isNativeError(thrown) ? thrown : undefined;
    if (nativeError) rememberAppErrorNativeFrames(nativeError);
    let error = toAppError(classified);
    if (!error)
      return new IpcAppErrorRejection(
        legacy,
        undefined,
        thrown,
        operationFailure,
      );
    if (
      !operationFailure &&
      error.code === 'app.unexpected' &&
      error.detail.name !== 'AppErrorValidation'
    ) {
      error = toAppError(classifySystemError(thrown)) ?? error;
    }
    // A shape recorded at its origin keeps that origin's identity untouched.
    if (error.recordedBy === undefined)
      error = { ...error, source: error.source ?? ipcSource(channel) };
    // The daemon's reference for its own failure, so this report, the
    // renderer and the daemon's record name one failure (CAN-8606).
    const daemonReference =
      error.recordedBy === undefined ? daemonErrorReference(thrown) : undefined;
    if (daemonReference !== undefined)
      error = { ...error, referenceId: daemonReference };
    // The daemon's dotted code, already grammar-checked by the payload schema;
    // this adds the length cap. Telemetry re-applies its reviewed allowlist.
    // A shape recorded at its origin stays untouched.
    const operationCode = AppErrorDetailSchema.shape.operationCode.safeParse(
      operationFailure?.code,
    );
    if (
      operationCode.success &&
      operationCode.data !== undefined &&
      error.recordedBy === undefined
    )
      error = {
        ...error,
        detail: { ...error.detail, operationCode: operationCode.data },
      };
    // An unexpected daemon failure's class, code and frames; the telemetry
    // builder re-applies its allowlists. A recorded shape stays untouched.
    const diagnostic =
      error.recordedBy === undefined
        ? readIpcOperationDiagnostic(thrown)
        : undefined;
    if (diagnostic)
      error = {
        ...error,
        detail: {
          ...error.detail,
          name: diagnostic.name,
          ...(diagnostic.code === undefined ? {} : { errno: diagnostic.code }),
        },
      };
    // A typed failure, local or from the daemon, carries its system code in
    // `details.errno` (CAN-7114); only an allowlisted code is kept, and only
    // when the diagnostic above supplied none.
    const errno = AppErrorDetailSchema.shape.errno.safeParse(
      safeErrorProperty(
        safeErrorProperty(safeErrorProperty(thrown, 'payload'), 'details'),
        'errno',
      ),
    );
    if (
      errno.success &&
      errno.data !== undefined &&
      error.detail.errno === undefined &&
      error.recordedBy === undefined
    )
      error = { ...error, detail: { ...error.detail, errno: errno.data } };
    try {
      error =
        reportMainAppError(error, {
          operationFailure: normalizeAppErrorOperationFailure(operationFailure),
          ...(diagnostic ? { frames: diagnostic.frames } : {}),
          ...(nativeError
            ? { nativeError }
            : { thrownType: getAppErrorThrownType(thrown) }),
        })?.error ?? error;
    } catch {
      /* Leave shape unrecorded. */
    }
    // A report merged with a matching one returns that one's reference;
    // this failure keeps the daemon's own (CAN-8606).
    if (daemonReference !== undefined)
      error = { ...error, referenceId: daemonReference };
    // Logged whether or not the report was sent, so local-only and
    // telemetry-off builds still get the line.
    logIpcDefect(error);
    // The local record exists with telemetry off; it never changes or delays
    // the rejection (CAN-7137).
    try {
      recordIpcRequestFailure({ error, thrown, operationFailure });
    } catch {
      /* Recording is best effort. */
    }
    // These expected refusals carry fixed recovery copy, as does a retired
    // chat scope's permanent refusal. Stable keeps the cause and all
    // caller-supplied copy subject to the usual redaction. An Orchestrator
    // (App Advisor) save or an MCP account write lost after its send may
    // have completed: reload or refresh first (CAN-9910, CAN-9913 7.11ap).
    // An account MCP probe refused for login asks for a login (CAN-10372).
    const stableCopy =
      channel === IPC_CHANNELS.appAdvisorSaveClaudeMd &&
      thrown instanceof OrchestratorInstructionsConflictError
        ? OrchestratorInstructionsConflictError.copy
        : (channel === IPC_CHANNELS.appAdvisorSaveClaudeMd ||
              channel === IPC_CHANNELS.appAdvisorSettingsSave ||
              // Remote Control's settings save (CAN-5985) carries the same
              // instructions and settings writes.
              channel === IPC_CHANNELS.appAdvisorSettingsPatch) &&
            operationFailure?.code === APP_ADVISOR_UNCERTAIN_WRITE.code
          ? APP_ADVISOR_UNCERTAIN_WRITE.copy
          : operationFailure?.code === MCP_ACCOUNT_UNCERTAIN_WRITE.code
            ? MCP_ACCOUNT_UNCERTAIN_WRITE.copy
            : operationFailure?.code === MCP_ACCOUNT_SIGN_IN_REQUIRED.code
              ? MCP_ACCOUNT_SIGN_IN_REQUIRED.copy
              : operationFailure?.code === WORKTREE_CREATE_UNCERTAIN_WRITE.code
                ? WORKTREE_CREATE_UNCERTAIN_WRITE.copy
                : operationFailure?.code ===
                    WORKTREE_REPAIR_UNCERTAIN_WRITE.code
                  ? WORKTREE_REPAIR_UNCERTAIN_WRITE.copy
                  : (custodyRefusalCopy(channel, thrown) ??
                    retiredScopeCopy(thrown, error.code) ??
                    (thrown instanceof IpcReplyTooLargeError
                      ? IpcReplyTooLargeError.copy
                      : undefined) ??
                    getAppErrorDefinition(error.code).copy);
    return new IpcAppErrorRejection(
      raw || preservesLegacyErrorText(channel, legacy)
        ? legacy
        : legacyCopyText(stableCopy),
      wireError(error, raw, stableCopy),
      thrown,
      operationFailure,
    );
  } catch {
    // No serialization/reporting/property-access failure may expose stable raw text.
    try {
      return new IpcAppErrorRejection(
        raw ? legacy : SAFE_FALLBACK,
        undefined,
        thrown,
        operationFailure,
      );
    } catch {
      return new Error(raw ? legacy : SAFE_FALLBACK);
    }
  }
}

/**
 * The reference the daemon gave a failure it reported (CAN-8606). Only a
 * daemon client keeps one, and only main's verified daemon connection asks
 * for them; a reference from anywhere else, or a malformed one, is ignored.
 * A daemon route or legacy handler that rebuilds the refusal carries the
 * client error along on its own key, read here and nowhere else.
 */
function daemonErrorReference(thrown: unknown): string | undefined {
  const failure = carriedDaemonError(
    findInIpcErrorChain(
      thrown,
      (value): value is object => carriedDaemonError(value) !== undefined,
    ),
  );
  const parsed = CanopyErrorReferenceIdSchema.safeParse(
    failure?.payload.referenceId,
  );
  return parsed.success ? parsed.data : undefined;
}
