import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import {
  CANOPY_OUTCOME_UNKNOWN_MESSAGE,
  isCanopyAnswer,
} from '@canopy/core-client/outcome';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { DAEMON_LEASE_FENCED_MESSAGES } from '@canopy/core-runtime/runtime/errors';
import { UnsupportedInstructionLayoutError } from '@canopy/core-runtime/node/workspace/instruction-files';
import type {
  AppAdvisorClaudeMdLoadResponse,
  AppAdvisorClaudeMdSaveRequest,
  AppAdvisorClaudeMdSaveResponse,
  AppAdvisorSettingsSaveRequest,
  AppAdvisorWorkspaceSettingsFile,
} from '@canopy/desktop-shared/types';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CORE_APP_ADVISOR_WORKSPACE_GRANTS,
  type CoreAppAdvisorFileIndexGetResult,
  type CoreAppAdvisorSettingsLoadResult,
  type CoreAppAdvisorSettingsViewResult,
  type CoreAppAdvisorSettingsSaveParams,
} from '@canopy/protocol/canopy-core';
import { OrchestratorInstructionsConflictError } from '@canopy/protocol/remote-control/shell';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from '../canopy-runtime/electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessionOptions,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { getDaemonOwnerSession } from '../canopy-runtime/electron-daemon-owner';
import { getDataDir, isSameDataRoot } from './paths';

/*
 * Electron main's Orchestrator (App Advisor) instructions and workspace
 * settings on core-daemon (CAN-9910):
 * - `core.appAdvisor.instructions.scaffold`
 * - `core.appAdvisor.instructions.load`
 * - `core.appAdvisor.instructions.save`
 * - `core.appAdvisor.settings.load`
 * - `core.appAdvisor.settings.read`
 * - `core.appAdvisor.settings.save`
 * - `core.appAdvisor.fileIndex.get` (CAN-9909: the configuration composer's
 *   index of the Orchestrator home)
 *
 * - `core.appAdvisor.settings.view` (CAN-9910)
 *
 * All eight run only on core-daemon as the launching desktop's proven peer,
 * on macOS, Linux, and Windows. They fail closed: an outage, a missing grant,
 * or a daemon on another data folder is a typed refusal, and Electron main
 * never reads or writes `settings.json` or writes `instruction-save.json` or
 * the managed `AGENTS.md`/`CLAUDE.md` pair in process instead.
 *
 * Each keyed save gets one fresh idempotency key and one dispatch. If the
 * reply is lost, cancelled after dispatch, lease-fenced, or hits the daemon's
 * queued-writer deadline, the route throws a typed unconfirmed outcome
 * (`CANOPY_OUTCOME_UNKNOWN_CODE`, `retry: never`) and never resends.
 */

const SCAFFOLD = 'core.appAdvisor.instructions.scaffold' as const;
const LOAD = 'core.appAdvisor.instructions.load' as const;
const SAVE_INSTRUCTIONS = 'core.appAdvisor.instructions.save' as const;
const LOAD_SETTINGS = 'core.appAdvisor.settings.load' as const;
const VIEW_SETTINGS = 'core.appAdvisor.settings.view' as const;
const READ_SETTINGS = 'core.appAdvisor.settings.read' as const;
const SAVE_SETTINGS = 'core.appAdvisor.settings.save' as const;
const FILE_INDEX = 'core.appAdvisor.fileIndex.get' as const;

type WorkspaceOp =
  | typeof SCAFFOLD
  | typeof LOAD
  | typeof SAVE_INSTRUCTIONS
  | typeof LOAD_SETTINGS
  | typeof VIEW_SETTINGS
  | typeof READ_SETTINGS
  | typeof SAVE_SETTINGS
  | typeof FILE_INDEX;

/** Every desktop platform routes; Windows main is its daemon's proven peer. */
export const DAEMON_APP_ADVISOR_WORKSPACE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export function selectDaemonAppAdvisorWorkspace(): boolean {
  try {
    return (
      DAEMON_APP_ADVISOR_WORKSPACE_PLATFORMS[hostPlatformOperatingSystem()] ===
      true
    );
  } catch {
    return false;
  }
}

/** Raised when `core.appAdvisor.settings.save` fails an `expectedConfigRevision` guard. */
export class AppAdvisorSettingsRevisionConflictError extends Error {
  constructor(
    message = 'The appAdvisor settings changed since they were read. Read them again first.',
  ) {
    super(message);
    this.name = 'AppAdvisorSettingsRevisionConflictError';
  }
}

function unavailable(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: `Couldn't reach the ${ORCHESTRATOR_LABEL} workspace because the app's background service isn't available. Try again in a moment.`,
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

const UNCONFIRMED_MESSAGES = {
  [SAVE_INSTRUCTIONS]:
    "Couldn't confirm the instructions were saved because the app's background service stopped answering. Reload the instructions to check them before saving again.",
  [SAVE_SETTINGS]: `Couldn't confirm the ${ORCHESTRATOR_LABEL} settings were saved because the app's background service stopped answering. Reload the settings to check them before saving again.`,
} as const;

function unconfirmed(
  operation: keyof typeof UNCONFIRMED_MESSAGES,
  cause: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: CANOPY_OUTCOME_UNKNOWN_CODE,
      message: UNCONFIRMED_MESSAGES[operation],
      retry: { kind: 'never' },
    },
    cause,
  );
}

function notOffered(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: `Couldn't reach the ${ORCHESTRATOR_LABEL} workspace because the app's background service doesn't offer it. Quit and reopen the app.`,
    retry: { kind: 'never' },
  });
}

function definitiveAnswer(error: unknown): boolean {
  if (!isCanopyAnswer(error)) return false;
  if (
    error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
  ) {
    const { kind, code, message, retry } = error.payload;
    if (
      kind === 'unavailable' &&
      retry.kind === 'never' &&
      (code === CANOPY_OUTCOME_UNKNOWN_CODE ||
        (code === undefined && message === CANOPY_OUTCOME_UNKNOWN_MESSAGE))
    ) {
      return false;
    }
    if (
      kind === 'cancelled' ||
      (kind === 'not_found' &&
        message === DAEMON_LEASE_FENCED_MESSAGES.evicted) ||
      (kind === 'failed_precondition' &&
        message === DAEMON_LEASE_FENCED_MESSAGES.moved)
    ) {
      return false;
    }
  }
  return true;
}

function mapDaemonDomainError(error: unknown): never {
  if (
    error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
  ) {
    if (error.payload.code === 'core.appAdvisor.instructions.conflict') {
      throw new OrchestratorInstructionsConflictError(error);
    }
    if (
      error.payload.code === 'core.appAdvisor.instructions.unsupportedLayout'
    ) {
      throw new UnsupportedInstructionLayoutError(error.payload.message);
    }
    if (error.payload.code === 'core.appAdvisor.settings.revisionConflict') {
      throw new AppAdvisorSettingsRevisionConflictError(error.payload.message);
    }
  }
  throw error;
}

export interface DaemonAppAdvisorWorkspaceSender {
  scaffold(): Promise<void>;
  loadInstructions(): Promise<AppAdvisorClaudeMdLoadResponse>;
  saveInstructions(
    request: AppAdvisorClaudeMdSaveRequest,
    idempotencyKey: string,
  ): Promise<AppAdvisorClaudeMdSaveResponse>;
  loadSettings(): Promise<CoreAppAdvisorSettingsLoadResult>;
  viewSettings(): Promise<CoreAppAdvisorSettingsViewResult>;
  readSettings(): Promise<AppAdvisorWorkspaceSettingsFile>;
  saveSettings(
    params: CoreAppAdvisorSettingsSaveParams,
    idempotencyKey: string,
  ): Promise<AppAdvisorWorkspaceSettingsFile>;
  /** One page of the Orchestrator home's file index (CAN-9909). */
  readFileIndex(cursor?: string): Promise<CoreAppAdvisorFileIndexGetResult>;
}

/**
 * Builds the Orchestrator workspace sender on main's proven peer route
 * session. Exported for tests that inject a fake daemon connection.
 */
export function appAdvisorWorkspaceSender(
  host: Omit<
    ElectronDaemonRouteSessionOptions<ElectronDaemonClient>,
    'operations' | 'clientInstanceId' | 'grants' | 'unavailable' | 'notOffered'
  >,
): DaemonAppAdvisorWorkspaceSender {
  const sessions = createElectronDaemonRouteSessions<ElectronDaemonClient>({
    ...host,
    operations: [
      SCAFFOLD,
      LOAD,
      SAVE_INSTRUCTIONS,
      LOAD_SETTINGS,
      VIEW_SETTINGS,
      READ_SETTINGS,
      SAVE_SETTINGS,
      FILE_INDEX,
    ],
    clientInstanceId: 'electron-main:app-advisor-workspace',
    grants: [
      CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsRead,
      CORE_APP_ADVISOR_WORKSPACE_GRANTS.instructionsWrite,
      CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsRead,
      CORE_APP_ADVISOR_WORKSPACE_GRANTS.settingsWrite,
    ],
    unavailable,
    notOffered,
  });

  const run = async <T>(
    operation: WorkspaceOp,
    call: Parameters<typeof sessions.run<T>>[1],
  ): Promise<T> => {
    const deadline = AbortSignal.timeout(10_000);
    let acquired = false;
    for (;;) {
      try {
        return await sessions.run(operation, (session, options) => {
          acquired = true;
          return call(session, options);
        });
      } catch (error) {
        if (acquired) throw error;
        const busy =
          error instanceof CanopyOperationError ? error.runtimeCause : null;
        if (
          typeof busy !== 'object' ||
          busy === null ||
          !(await host.connections().idle?.(busy, deadline))
        ) {
          throw error;
        }
      }
    }
  };

  async function saveKeyed<T>(
    operation: typeof SAVE_INSTRUCTIONS | typeof SAVE_SETTINGS,
    call: (
      session: Parameters<Parameters<typeof sessions.run<T>>[1]>[0],
      options: Parameters<Parameters<typeof sessions.run<T>>[1]>[1] & {
        readonly markDispatched: () => void;
      },
    ) => Promise<T>,
  ): Promise<T> {
    let dispatched = false;
    let answered = false;
    try {
      return await run<T>(operation, async (session, options) => {
        try {
          return await call(session, {
            ...options,
            markDispatched: () => {
              dispatched = true;
            },
          });
        } catch (error) {
          answered = definitiveAnswer(error);
          throw error;
        }
      });
    } catch (error) {
      if (dispatched && !answered) throw unconfirmed(operation, error);
      mapDaemonDomainError(error);
    }
  }

  return {
    scaffold: async () => {
      try {
        await run(SCAFFOLD, (session, options) =>
          session.instruction(SCAFFOLD, {}, options),
        );
      } catch (error) {
        mapDaemonDomainError(error);
      }
    },
    loadInstructions: async () => {
      try {
        return await run(LOAD, (session, options) =>
          session.instruction(LOAD, {}, options),
        );
      } catch (error) {
        mapDaemonDomainError(error);
      }
    },
    saveInstructions: async (request, idempotencyKey) => {
      const result = await saveKeyed(SAVE_INSTRUCTIONS, (session, options) =>
        session.instruction(SAVE_INSTRUCTIONS, request, {
          ...options,
          metadata: { ...options.metadata, idempotencyKey },
        }),
      );
      return result.revision;
    },
    loadSettings: () =>
      run(LOAD_SETTINGS, (session, options) =>
        session.instruction(LOAD_SETTINGS, {}, options),
      ),
    viewSettings: async () => {
      try {
        return await run(VIEW_SETTINGS, (session, options) =>
          session.instruction(VIEW_SETTINGS, {}, options),
        );
      } catch (error) {
        mapDaemonDomainError(error);
      }
    },
    readSettings: async () => {
      try {
        return await run(READ_SETTINGS, (session, options) =>
          session.query(READ_SETTINGS, {}, options),
        );
      } catch (error) {
        mapDaemonDomainError(error);
      }
    },
    saveSettings: (params, idempotencyKey) =>
      saveKeyed(SAVE_SETTINGS, (session, options) =>
        session.instruction(SAVE_SETTINGS, params, {
          ...options,
          metadata: { ...options.metadata, idempotencyKey },
        }),
      ),
    readFileIndex: async (cursor) => {
      try {
        return await run(FILE_INDEX, (session, options) =>
          session.query(
            FILE_INDEX,
            cursor === undefined ? {} : { cursor },
            options,
          ),
        );
      } catch (error) {
        mapDaemonDomainError(error);
      }
    },
  };
}

let sender: DaemonAppAdvisorWorkspaceSender | undefined;

function production(): DaemonAppAdvisorWorkspaceSender {
  return (sender ??= appAdvisorWorkspaceSender({
    selected: selectDaemonAppAdvisorWorkspace,
    connections: getElectronDaemonConnections,
    filesContext: getElectronDaemonFilesContext,
    sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
    health: {
      isLatched: () => getElectronDaemonHealth().isLatched(),
      enableConsumer: () =>
        getElectronDaemonHealth().setConsumerEnabled('bots', true),
      noteFallback: () => undefined,
    },
    onLeaseActive: onElectronDaemonLeaseActive,
    adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
    isAnotherBuild: isAdmittedAnotherBuildDaemon,
  }));
}

/** Tests only: replaces the sender used by `app-advisor-workspace.ts`. */
export function setDaemonAppAdvisorWorkspaceSenderForTests(
  next: DaemonAppAdvisorWorkspaceSender | undefined,
): void {
  sender = next;
}

export function scaffoldAppAdvisorHomeInDaemon(): Promise<void> {
  return production().scaffold();
}

export function loadAppAdvisorInstructionsInDaemon(): Promise<AppAdvisorClaudeMdLoadResponse> {
  return production().loadInstructions();
}

export function saveAppAdvisorInstructionsInDaemon(
  request: AppAdvisorClaudeMdSaveRequest,
): Promise<AppAdvisorClaudeMdSaveResponse> {
  return production().saveInstructions(request, randomUUID());
}

export function loadAppAdvisorSettingsInDaemon(): Promise<CoreAppAdvisorSettingsLoadResult> {
  return production().loadSettings();
}

export async function readAppAdvisorSettingsViewInDaemon(): Promise<CoreAppAdvisorSettingsViewResult> {
  const { registerDaemonCatalogOwnerHandler } =
    await import('./daemon-catalog-selection-route');
  const { ensureDaemonPipelineOwnerSettlement } =
    await import('../pipelines/daemon-pipeline-owner');
  registerDaemonCatalogOwnerHandler();
  await ensureDaemonPipelineOwnerSettlement().catch((error: unknown) => {
    throw unavailable(error);
  });
  return production().viewSettings();
}

export function readAppAdvisorSettingsInDaemon(): Promise<AppAdvisorWorkspaceSettingsFile> {
  return production().readSettings();
}

export function saveAppAdvisorSettingsInDaemon(
  request: AppAdvisorSettingsSaveRequest,
  expectedConfigRevision?: number,
  idempotencyKey?: string,
): Promise<AppAdvisorWorkspaceSettingsFile> {
  const params: CoreAppAdvisorSettingsSaveParams = {
    ...(request.description !== undefined
      ? { description: request.description }
      : {}),
    ...(request.archiveRetentionDays !== undefined
      ? { archiveRetentionDays: request.archiveRetentionDays }
      : {}),
    ...(request.autoArchiveDays !== undefined
      ? { autoArchiveDays: request.autoArchiveDays }
      : {}),
    ...(expectedConfigRevision !== undefined ? { expectedConfigRevision } : {}),
  };
  return production().saveSettings(params, idempotencyKey ?? randomUUID());
}

/**
 * The Orchestrator home's file index for the configuration composer, every
 * page read from core-daemon (CAN-9909). Electron main never walks the home
 * itself; an outage is the route's typed refusal.
 */
export async function readAppAdvisorFileIndexInDaemon(): Promise<
  CoreAppAdvisorFileIndexGetResult['repos']
> {
  const sender = production();
  let page = await sender.readFileIndex();
  const repos = page.repos.map((repo) => ({ ...repo, files: [...repo.files] }));
  while (page.nextCursor !== null) {
    page = await sender.readFileIndex(page.nextCursor);
    for (const next of page.repos) {
      const into = repos.find((repo) => repo.repoId === next.repoId);
      if (into) into.files.push(...next.files);
      else repos.push({ ...next, files: [...next.files] });
    }
  }
  return repos;
}
