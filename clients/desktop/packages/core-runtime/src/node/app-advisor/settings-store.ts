import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol';
import { MAX_ARCHIVE_RETENTION_DAYS } from '@canopy/protocol/archive-retention';
import { APP_ADVISOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import { catalogContentRevision } from '../catalog';
import { isErrnoException, isRecord } from '../type-guards';
import { createSerialQueue } from '../w5/file-store';
import { UnsupportedInstructionLayoutError } from '../workspace/instruction-files';
import {
  assertAppAdvisorDirsLinkFree,
  writeFileAtomicallyDurably,
} from './instructions-store';

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const NONBLOCK = constants.O_NONBLOCK ?? 0;

export interface AppAdvisorWorkspaceSettings {
  readonly version: 1;
  readonly description?: string;
  readonly archiveRetentionDays: number | null;
  readonly autoArchiveDays: number | null;
}

export interface AppAdvisorWorkspaceSettingsPatch {
  readonly description?: string;
  readonly archiveRetentionDays?: number | null;
  readonly autoArchiveDays?: number | null;
  readonly expectedConfigRevision?: number;
}

const DEFAULT_SETTINGS: AppAdvisorWorkspaceSettings = {
  version: 1,
  archiveRetentionDays: null,
  autoArchiveDays: null,
};

export class AppAdvisorSettingsRevisionConflictError extends Error {
  constructor(
    message = 'The appAdvisor settings changed since they were read. Read them again first.',
  ) {
    super(message);
    this.name = 'AppAdvisorSettingsRevisionConflictError';
  }
}

function resolveAutoArchiveDays(
  autoArchiveDays: number | null | undefined,
): number | null {
  return Number.isInteger(autoArchiveDays) &&
    Number(autoArchiveDays) >= 1 &&
    Number(autoArchiveDays) <= MAX_ARCHIVE_RETENTION_DAYS
    ? Number(autoArchiveDays)
    : null;
}

export function normalizeAppAdvisorWorkspaceSettings(
  value: unknown,
): AppAdvisorWorkspaceSettings {
  if (!isRecord(value) || value.version !== 1) {
    return { ...DEFAULT_SETTINGS };
  }
  const description =
    typeof value.description === 'string' ? value.description : undefined;
  const archiveRetentionDays =
    value.archiveRetentionDays === null ||
    (typeof value.archiveRetentionDays === 'number' &&
      Number.isInteger(value.archiveRetentionDays) &&
      value.archiveRetentionDays >= 0 &&
      value.archiveRetentionDays <= MAX_ARCHIVE_RETENTION_DAYS)
      ? value.archiveRetentionDays
      : null;
  const autoArchiveDays =
    value.autoArchiveDays === null ||
    (typeof value.autoArchiveDays === 'number' &&
      Number.isInteger(value.autoArchiveDays) &&
      value.autoArchiveDays >= 1 &&
      value.autoArchiveDays <= MAX_ARCHIVE_RETENTION_DAYS)
      ? value.autoArchiveDays
      : null;
  return {
    version: 1,
    ...(description !== undefined ? { description } : {}),
    archiveRetentionDays,
    autoArchiveDays,
  };
}

export interface AppAdvisorSettingsStoreOptions {
  readonly dataRoot: string;
  readonly platform?: NodeJS.Platform;
  readonly syncDirectory?: (directoryPath: string) => Promise<void>;
  readonly warn?: (message: string, error?: unknown) => void;
  readonly touchAllWorkEntries: (
    touchedAt: string,
    options?: { readonly assertCanCommit?: () => void },
  ) => Promise<void>;
  readonly now?: () => number;
}

export interface AppAdvisorSettingsStore {
  readonly settingsFilePath: string;
  read(): Promise<AppAdvisorWorkspaceSettings>;
  load<T>(
    apply: (current: AppAdvisorWorkspaceSettings) => Promise<T>,
  ): Promise<T>;
  save(
    patch: AppAdvisorWorkspaceSettingsPatch,
    checkNotEnded?: () => void,
  ): Promise<AppAdvisorWorkspaceSettings>;
}

export function createAppAdvisorSettingsStore(
  options: AppAdvisorSettingsStoreOptions,
): AppAdvisorSettingsStore {
  const platform = options.platform ?? 'linux';
  const appWorkspacesRoot = join(options.dataRoot, 'app-workspaces');
  const appAdvisorDir = join(appWorkspacesRoot, APP_ADVISOR_PROJECT_ID);
  const settingsFilePath = join(appAdvisorDir, 'settings.json');
  const serialize = createSerialQueue();
  const now = options.now ?? Date.now;

  async function readCurrent(): Promise<AppAdvisorWorkspaceSettings> {
    await assertAppAdvisorDirsLinkFree([appWorkspacesRoot, appAdvisorDir]);
    try {
      const linkInfo = await lstat(settingsFilePath);
      if (linkInfo.isSymbolicLink()) {
        throw new UnsupportedInstructionLayoutError(
          `The ${ORCHESTRATOR_LABEL} settings file must not be a symbolic link.`,
        );
      }
      if (!linkInfo.isFile()) {
        throw new UnsupportedInstructionLayoutError(
          `The ${ORCHESTRATOR_LABEL} settings path must be a regular file.`,
        );
      }
      const handle = await open(
        settingsFilePath,
        constants.O_RDONLY | NOFOLLOW | NONBLOCK,
      );
      let raw: string;
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          throw new UnsupportedInstructionLayoutError(
            `The ${ORCHESTRATOR_LABEL} settings path must be a regular file.`,
          );
        }
        raw = await handle.readFile('utf8');
      } finally {
        await handle.close();
      }
      return normalizeAppAdvisorWorkspaceSettings(JSON.parse(raw));
    } catch (error) {
      if (
        error instanceof SyntaxError ||
        (isErrnoException(error) && error.code === 'ENOENT')
      ) {
        return { ...DEFAULT_SETTINGS };
      }
      if (isErrnoException(error) && error.code === 'ELOOP') {
        throw new UnsupportedInstructionLayoutError(
          `The ${ORCHESTRATOR_LABEL} settings file must not be a symbolic link.`,
        );
      }
      throw error;
    }
  }

  return {
    settingsFilePath,
    read: readCurrent,
    load: (apply) => serialize(async () => apply(await readCurrent())),

    save: (patch, checkNotEnded) =>
      serialize(async () => {
        checkNotEnded?.();
        const current = await readCurrent();
        if (patch.expectedConfigRevision !== undefined) {
          const currentRevision = catalogContentRevision({
            archiveRetentionDays: current.archiveRetentionDays,
            autoArchiveDays: current.autoArchiveDays,
          });
          if (currentRevision !== patch.expectedConfigRevision) {
            throw new AppAdvisorSettingsRevisionConflictError();
          }
        }
        const settings = normalizeAppAdvisorWorkspaceSettings({
          ...current,
          ...(patch.description !== undefined
            ? { description: patch.description }
            : {}),
          ...(patch.archiveRetentionDays !== undefined
            ? { archiveRetentionDays: patch.archiveRetentionDays }
            : {}),
          ...(patch.autoArchiveDays !== undefined
            ? { autoArchiveDays: patch.autoArchiveDays }
            : {}),
        });
        const enablingAutoArchive =
          resolveAutoArchiveDays(current.autoArchiveDays) === null &&
          resolveAutoArchiveDays(settings.autoArchiveDays) !== null;
        if (enablingAutoArchive) {
          await assertAppAdvisorDirsLinkFree([
            appWorkspacesRoot,
            appAdvisorDir,
          ]);
          checkNotEnded?.();
          await mkdir(dirname(settingsFilePath), { recursive: true });
          await options.touchAllWorkEntries(
            new Date(now()).toISOString(),
            checkNotEnded ? { assertCanCommit: checkNotEnded } : undefined,
          );
        }
        await assertAppAdvisorDirsLinkFree([appWorkspacesRoot, appAdvisorDir]);
        await writeFileAtomicallyDurably(
          settingsFilePath,
          `${JSON.stringify(settings, null, 2)}\n`,
          {
            mode: 0o600,
            platform,
            tempPrefix: '.settings-',
            syncDirectory: options.syncDirectory,
            warn: options.warn,
            beforeRename: checkNotEnded,
          },
        );
        return settings;
      }),
  };
}
