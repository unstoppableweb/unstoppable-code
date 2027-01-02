import { AGENT_STOPPING_REASON } from '../canopy-runtime/main-hosted-stopping-agents';
import { MessageRefusedBeforeSaveError } from '../lib/message-refusal';
import { isNativeError } from 'node:util/types';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { W5RecordOverloadedError } from '@canopy/core-runtime/node/w5/file-store';
import {
  COWORK_FOLDER_NOT_ANSWERING_MESSAGE,
  COWORK_FOLDER_NOT_ANSWERING_REASON,
} from '@canopy/core-runtime/node/workspace/cowork-folder';
import {
  ExecutionSecretSourceUnavailableError,
  MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
} from '@canopy/core-runtime/node/execution-secrets';
import {
  RetiredChatScopeError,
  retiredChatScopeCopy,
} from '../lib/retired-chat-scope-guard';
import { CombineRefusedError } from '../lib/combine-refusal';
import { OtherProjectRefusedError } from '../lib/other-project-refusal';
import {
  CHAT_STEER_NOTICES,
  type ChatSteerNotice,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { readCoworkFolderMissing } from '@canopy/protocol/canopy-core';
import { OrchestratorInstructionsConflictError } from '@canopy/protocol/remote-control/shell';
import { PAIRED_SESSION_REFRESH_RESOURCE } from '@canopy/protocol/remote-control';
import { isCreditHeldPressRefusal } from '@canopy/desktop-shared/lib/ai-credits-funding';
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
  isBotOwnerRefusalMessage,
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
import { WorkspaceDeletionRefusedError } from '../lib/workspace-deletion-refusal';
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
  } catch {}
}

export const MCP_ACCOUNT_UNCERTAIN_WRITE = {
  code: 'core.catalog.mcpAccount.daemonUnavailable',
  copy: {
    title: 'The change may have completed.',
    description: 'Refresh to check before you try again.',
  },
} as const;

const MCP_ACCOUNT_SIGN_IN_REQUIRED = {
  code: 'core.catalog.mcpServer.accountSignInRequired',
  copy: { title: ACCOUNT_MCP_SIGN_IN_MESSAGE },
} as const;

const MCP_SERVER_SECRETS_UNAVAILABLE = {
  codes: new Set<string>([
    'core.catalog.mcpServer.serverSecretsUnavailable',
    'core.integration.mcpOAuth.serverSecretsUnavailable',
  ]),
  copy: { title: MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR },
} as const;

function mcpServerSecretsRefusal(
  thrown: unknown,
  operationFailure: IpcOperationFailure | undefined,
): boolean {
  return operationFailure
    ? operationFailure.code !== undefined &&
        MCP_SERVER_SECRETS_UNAVAILABLE.codes.has(operationFailure.code)
    : findInIpcErrorChain(
        thrown,
        (value): value is ExecutionSecretSourceUnavailableError =>
          value instanceof ExecutionSecretSourceUnavailableError,
      ) !== undefined;
}

export const APP_ADVISOR_UNCERTAIN_WRITE = {
  code: CANOPY_OUTCOME_UNKNOWN_CODE,
  copy: {
    title: 'The change may have completed.',
    description: 'Reload to check before you save again.',
  },
} as const;

export const WORKTREE_CREATE_UNCERTAIN_WRITE = {
  code: 'core.worktree.create.outcomeUnknown',
  copy: {
    title: 'The worktree may have been created.',
    description: 'Check your worktrees before trying again.',
  },
} as const;

export const WORKTREE_REPAIR_UNCERTAIN_WRITE = {
  code: 'core.worktree.repair.outcomeUnknown',
  copy: {
    title: 'The worktree may have been repaired.',
    description: 'Check the worktree before trying again.',
  },
} as const;

const PIPELINE_ENABLEMENT_DELETED = {
  code: 'core.pipeline.definitionNotFound',
  copy: { title: 'This workflow no longer exists.' },
} as const;

function pipelineEnablementCopy(
  channel: string,
  operationFailure: IpcOperationFailure | undefined,
): AppError['copy'] | undefined {
  return channel === IPC_CHANNELS.preferencesSetPipelineDisabled &&
    operationFailure?.code === PIPELINE_ENABLEMENT_DELETED.code
    ? PIPELINE_ENABLEMENT_DELETED.copy
    : undefined;
}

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

function messageRefusalCopy(
  channel: string,
  thrown: unknown,
): AppError['copy'] | undefined {
  return channel === IPC_CHANNELS.chatSendMessage &&
    thrown instanceof MessageRefusedBeforeSaveError
    ? thrown.shownCopy
    : undefined;
}

function creditHeldPressCopy(
  channel: string,
  thrown: unknown,
): AppError['copy'] | undefined {
  return channel === IPC_CHANNELS.chatQueueForce &&
    thrown instanceof Error &&
    isCreditHeldPressRefusal(thrown.message)
    ? { title: thrown.message }
    : undefined;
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
    thrown instanceof CanopyOperationError &&
    safeErrorProperty(thrown.payload.details, 'reason') ===
      AGENT_STOPPING_REASON
  )
    return { title: thrown.payload.message };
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
    const botOwner = safeErrorProperty(
      thrown.payload.details,
      'botOwnerRefusal',
    );
    if (isBotOwnerRefusalMessage(botOwner)) return { title: botOwner };
  }
  return undefined;
}

function coworkFolderNotAnswering(channel: string, thrown: unknown): boolean {
  return (
    channel === IPC_CHANNELS.workEntriesCreate &&
    thrown instanceof CanopyOperationError &&
    safeErrorProperty(thrown.payload.details, 'reason') ===
      COWORK_FOLDER_NOT_ANSWERING_REASON
  );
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

function remoteOperationFailure(
  thrown: unknown,
): IpcOperationFailure | undefined {
  if (!(thrown instanceof RpcRemoteError) || !thrown.operationFailure)
    return undefined;
  const { status, retry, code } = thrown.operationFailure;
  const parsed = IpcOperationFailureSchema.safeParse({
    status,
    ...(code ? { code } : {}),
    retry:
      retry.kind === 'after_refresh'
        ? { ...retry, resource: PAIRED_SESSION_REFRESH_RESOURCE }
        : retry,
    effects: 'unknown',
  });
  return parsed.success ? parsed.data : undefined;
}

function controllerAppErrorCode(code: AppErrorCode): AppErrorCode {
  return code === 'external.background_service_unavailable'
    ? 'external.remote_background_service_unavailable'
    : code;
}

function steerNoticeOf(
  channel: string,
  thrown: unknown,
  failure: IpcOperationFailure | undefined,
): ChatSteerNotice | undefined {
  if (
    channel !== IPC_CHANNELS.chatCommand ||
    failure?.status !== 'failed_precondition' ||
    failure.code !== undefined
  )
    return undefined;
  const reason = safeErrorProperty(
    safeErrorProperty(safeErrorProperty(thrown, 'payload'), 'details'),
    'reason',
  );
  return CHAT_STEER_NOTICES.find((notice) => notice.reason === reason);
}

export function toIpcRejection(
  channel: string,
  thrown: unknown,
  synchronous = false,
): Error {
  let raw = false;
  try {
    raw = ipcShowsRawErrorDetail();
  } catch {}
  const originalText = safeLegacyErrorText(thrown);
  let legacy = originalText;
  let operationFailure: IpcOperationFailure | undefined;
  try {
    if (synchronous && !(thrown instanceof Error))
      legacy = `Error: ${originalText}`;
    if (thrown instanceof IpcAppErrorRejection) return thrown;
    operationFailure =
      readIpcOperationFailure(thrown) ?? remoteOperationFailure(thrown);
    if (
      (channel === IPC_CHANNELS.chatCommand ||
        channel === IPC_CHANNELS.chatArchiveTab ||
        channel === IPC_CHANNELS.chatRestoreArchive) &&
      (operationFailure?.status === 'unavailable' ||
        operationFailure?.status === 'capability_unavailable') &&
      !operationFailure.code
    ) {
      const details = safeErrorProperty(
        safeErrorProperty(thrown, 'payload'),
        'details',
      );
      switch (safeErrorProperty(details, 'reason')) {
        case 'chat_still_closing':
          operationFailure.code = 'core.chat.close.stillClosing';
          break;
        case 'close_owner_update_required':
          operationFailure.code = 'core.chat.close.updateRequired';
          break;
        case 'secret_revocation_full':
          operationFailure.code = 'core.chat.close.cleanupPending';
          break;
        case 'secret_revocation_unreadable':
          operationFailure.code = 'core.chat.close.storageUnavailable';
          break;
        case 'secret_revocation_damaged':
          operationFailure.code = 'core.chat.close.storageDamaged';
          break;
      }
    }
    const steerNotice = steerNoticeOf(channel, thrown, operationFailure);
    if (operationFailure && steerNotice)
      operationFailure = { ...operationFailure, code: steerNotice.code };
    const missingFolder = readCoworkFolderMissing(thrown);
    if (missingFolder)
      return new IpcAppErrorRejection(
        missingFolder.message,
        undefined,
        thrown,
        operationFailure,
        missingFolder,
      );
    if (coworkFolderNotAnswering(channel, thrown))
      return new IpcAppErrorRejection(
        `Error: ${COWORK_FOLDER_NOT_ANSWERING_MESSAGE}`,
        {
          ...createAppError('external.service_unavailable', {
            source: ipcSource(channel),
          }),
          copy: { title: COWORK_FOLDER_NOT_ANSWERING_MESSAGE },
        },
        thrown,
        operationFailure,
      );
    if (thrown instanceof RpcClosedError)
      return new IpcAppErrorRejection(
        'RpcClosedError: The connection to the other computer closed.',
        undefined,
        thrown,
      );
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
      } catch {}
      if (hostReference.success)
        remoteError = { ...remoteError, referenceId: hostReference.data };
    }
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
    if (error.recordedBy === undefined)
      error = { ...error, source: error.source ?? ipcSource(channel) };
    const daemonReference =
      error.recordedBy === undefined ? daemonErrorReference(thrown) : undefined;
    if (daemonReference !== undefined)
      error = { ...error, referenceId: daemonReference };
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
    } catch {}
    if (daemonReference !== undefined)
      error = { ...error, referenceId: daemonReference };
    logIpcDefect(error);
    try {
      recordIpcRequestFailure({ error, thrown, operationFailure });
    } catch {}
    const stableCopy = steerNotice
      ? { title: steerNotice.message }
      : channel === IPC_CHANNELS.appAdvisorSaveClaudeMd &&
          thrown instanceof OrchestratorInstructionsConflictError
        ? OrchestratorInstructionsConflictError.copy
        : (channel === IPC_CHANNELS.appAdvisorSaveClaudeMd ||
              channel === IPC_CHANNELS.appAdvisorSettingsSave ||
              channel === IPC_CHANNELS.appAdvisorSettingsPatch) &&
            operationFailure?.code === APP_ADVISOR_UNCERTAIN_WRITE.code
          ? APP_ADVISOR_UNCERTAIN_WRITE.copy
          : operationFailure?.code === MCP_ACCOUNT_UNCERTAIN_WRITE.code
            ? MCP_ACCOUNT_UNCERTAIN_WRITE.copy
            : operationFailure?.code === MCP_ACCOUNT_SIGN_IN_REQUIRED.code
              ? MCP_ACCOUNT_SIGN_IN_REQUIRED.copy
              : mcpServerSecretsRefusal(thrown, operationFailure)
                ? MCP_SERVER_SECRETS_UNAVAILABLE.copy
                : operationFailure?.code ===
                    WORKTREE_CREATE_UNCERTAIN_WRITE.code
                  ? WORKTREE_CREATE_UNCERTAIN_WRITE.copy
                  : operationFailure?.code ===
                      WORKTREE_REPAIR_UNCERTAIN_WRITE.code
                    ? WORKTREE_REPAIR_UNCERTAIN_WRITE.copy
                    : (custodyRefusalCopy(channel, thrown) ??
                      pipelineEnablementCopy(channel, operationFailure) ??
                      retiredScopeCopy(thrown, error.code) ??
                      (thrown instanceof CombineRefusedError ||
                      thrown instanceof OtherProjectRefusedError
                        ? thrown.fixedCopy
                        : undefined) ??
                      (thrown instanceof WorkspaceDeletionRefusedError &&
                      thrown.reason === 'protected'
                        ? { title: thrown.message }
                        : undefined) ??
                      messageRefusalCopy(channel, thrown) ??
                      creditHeldPressCopy(channel, thrown) ??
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
