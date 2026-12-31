import { createHash } from 'node:crypto';
import {
  CATALOG_SKILL_REFUSAL_ERRORS,
  CatalogSkillRefusedError,
  type CatalogSkillRef,
  type CatalogSkillRefusal,
  type CoreSkillCatalogHost,
} from '@canopy/core-runtime/node/catalog';
import {
  CatalogSkillFrontmatterSchema,
  skillEntryId,
  type CanopyJsonValue,
  type CatalogSkillCloudShare,
  type CatalogSkillRow,
} from '@canopy/protocol/canopy-core';
import type { AppError } from '@canopy/protocol/app-errors';
import type { InstalledSkillInfo } from '@canopy/protocol/skills';
import type { IPCResultWithAppError } from '@canopy/execution-engine/types/pipeline';
import type * as SkillContext from '../skills/skill-install-context';
import type * as SkillService from '../skills/skill-service';
import { getLockKey } from '../skills/lock-file';
import { getSkillsRootDir } from '../skills/paths';
import {
  CloudCopyConsentStore,
  type CloudCopyConsent,
} from '../skills/cloud-copy-consents';
import { isInstalledSkillSourceId } from '../skills/installed-skill-cloud-copy';
import {
  readSkillLockSnapshot,
  skillLockEntryString,
} from '../skills/skill-lock-snapshot';

export class SkillServiceResultError extends Error {
  override readonly name = 'SkillServiceResultError';
  readonly appError: AppError | undefined;
  constructor(message: string, appError?: AppError) {
    super(message);
    this.appError = appError;
  }
}

export type SkillCatalogOperation =
  | 'list'
  | 'read'
  | 'filesList'
  | 'fileRead'
  | 'discover';

interface DesktopSkillCatalogDeps {
  service: typeof SkillService;
  context: typeof SkillContext;
}

const FAILURE_REFUSALS: Readonly<
  Record<SkillCatalogOperation, CatalogSkillRefusal>
> = {
  list: 'skills-unavailable',
  read: 'skills-unavailable',
  filesList: 'skills-unavailable',
  fileRead: 'skills-unavailable',
  discover: 'skill-discovery-failed',
};

const failureOf = (operation: SkillCatalogOperation): CatalogSkillRefusal =>
  FAILURE_REFUSALS[operation];

const PATH_INVALID = /^(Invalid skill path|Invalid file path)\.$/;
const NOT_FOUND = [
  /^Skill ".*" not found\.$/,
  /^SKILL\.md not found for ".*"\.$/,
  /^Built-in skill ".*" not found\.$/,
  /^File ".*" not found\.$/,
];

export function classifySkillServiceMessage(
  message: string,
): CatalogSkillRefusal | null {
  if (PATH_INVALID.test(message)) return 'skill-path-invalid';
  if (
    message.startsWith('Skill unavailable (') &&
    !message.startsWith('Skill unavailable (local-conflict)')
  )
    return 'skill-context-refused';
  if (NOT_FOUND.some((pattern) => pattern.test(message)))
    return 'skill-not-found';
  if (message.startsWith('Invalid source.')) return 'skill-source-invalid';
  return null;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const clip = (value: string, max: number): string => value.slice(0, max);

const isPlainObject = (
  value: unknown,
): value is Record<string, CanopyJsonValue> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function wireFrontmatter(frontmatter: Record<string, CanopyJsonValue>): {
  frontmatter: Record<string, CanopyJsonValue>;
  dropped: boolean;
} {
  const kept: Record<string, CanopyJsonValue> = {};
  let dropped = false;
  for (const [key, value] of Object.entries(frontmatter)) {
    if (CatalogSkillFrontmatterSchema.safeParse({ [key]: value }).success)
      kept[key] = value;
    else dropped = true;
  }
  return { frontmatter: kept, dropped };
}

const SKILL_CONTENT_HASH = /^[a-f0-9]{64}$/;

async function cloudShareOf(
  row: InstalledSkillInfo,
  readRawSkill: (localId: string) => Promise<string>,
  folderUnchanged?: (localId: string, remoteId: string) => Promise<boolean>,
): Promise<CatalogSkillCloudShare | undefined> {
  const link = row.remote
    ? {
        role: 'author' as const,
        remoteId: row.remote.remoteId,
        contentHash: row.remote.contentHash,
      }
    : row.installedFromShare
      ? {
          role: 'recipient' as const,
          remoteId: row.installedFromShare.remoteId,
          contentHash: row.installedFromShare.contentHash,
        }
      : undefined;
  if (link === undefined || link.remoteId === '' || link.remoteId.length > 512)
    return undefined;
  let localContentHash: string | null;
  try {
    localContentHash = createHash('sha256')
      .update(await readRawSkill(`${row.sourceId}/${row.name}`), 'utf8')
      .digest('hex');
  } catch {
    localContentHash = null;
  }
  if (
    localContentHash !== null &&
    folderUnchanged !== undefined &&
    !(await folderUnchanged(`${row.sourceId}/${row.name}`, link.remoteId))
  )
    localContentHash = null;
  return {
    role: link.role,
    remoteId: link.remoteId,
    linkedContentHash:
      link.contentHash !== undefined &&
      SKILL_CONTENT_HASH.test(link.contentHash)
        ? link.contentHash
        : null,
    localContentHash,
  };
}

const readCloudCopyConsent = (localId: string): CloudCopyConsent | null =>
  CloudCopyConsentStore.inSkillsRoot(getSkillsRootDir()).get(localId);

async function installedFolderUnchanged(
  localId: string,
  remoteId: string,
  fingerprint: (localId: string) => Promise<string>,
): Promise<boolean> {
  const consent = readCloudCopyConsent(localId);
  if (
    consent === null ||
    consent.remoteId !== remoteId ||
    consent.sourceFingerprint === undefined
  )
    return false;
  try {
    return (await fingerprint(localId)) === consent.sourceFingerprint;
  } catch {
    return false;
  }
}

async function loadDeps(): Promise<DesktopSkillCatalogDeps> {
  return {
    service: await import('../skills/skill-service'),
    context: await import('../skills/skill-install-context'),
  };
}

const refused = (
  refusal: CatalogSkillRefusal,
  cause: unknown,
): CatalogSkillRefusedError => new CatalogSkillRefusedError(refusal, cause);

function fail(
  result: Pick<IPCResultWithAppError<unknown>, 'error' | 'appError'>,
  operation: SkillCatalogOperation,
): CatalogSkillRefusedError {
  const fallback =
    operation === 'read'
      ? 'Skill not found.'
      : CATALOG_SKILL_REFUSAL_ERRORS[failureOf(operation)].message;
  const error = result.error ?? '';
  return refused(
    classifySkillServiceMessage(error) ?? failureOf(operation),
    new SkillServiceResultError(error || fallback, result.appError),
  );
}

async function call<T>(
  operation: SkillCatalogOperation,
  run: () => Promise<T> | T,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw refused(failureOf(operation), error);
  }
}

function succeeded<T>(
  result: IPCResultWithAppError<T>,
  operation: SkillCatalogOperation,
): T | undefined {
  if (!result.success) throw fail(result, operation);
  return result.data;
}

const SERVED_BY_DAEMON = 'Skill changes are served by core-daemon (CAN-9911).';

export function createDesktopSkillCatalogHost(): CoreSkillCatalogHost {
  let loaded: Promise<DesktopSkillCatalogDeps> | null = null;
  const deps = (): Promise<DesktopSkillCatalogDeps> => (loaded ??= loadDeps());

  const guard = async (
    ref: CatalogSkillRef,
    operation: SkillCatalogOperation,
  ): Promise<DesktopSkillCatalogDeps> => {
    const resolved = await deps();
    try {
      await resolved.context.assertStoredSkillContext(
        `${ref.sourceId}/${ref.skillName}`,
      );
    } catch (error) {
      throw refused(
        classifySkillServiceMessage(messageOf(error)) ?? failureOf(operation),
        error,
      );
    }
    return resolved;
  };

  return {
    async list() {
      const { service, context } = await deps();
      const loadedRows =
        succeeded(await call('list', () => service.loadSkills()), 'list') ?? [];
      let rows: typeof loadedRows;
      try {
        rows = await context.filterStoredSkillContexts(loadedRows);
      } catch (error) {
        throw refused('skills-unavailable', error);
      }
      try {
        rows = await context.annotateSharedSkillInstalls(rows);
      } catch {}
      const lock = await readSkillLockSnapshot();
      return Promise.all(
        rows.slice(0, 10_000).map(async (row): Promise<CatalogSkillRow> => {
          const origin = row.builtIn
            ? 'builtin'
            : row.custom
              ? 'custom'
              : 'installed';
          const entry =
            origin === 'installed' && lock.state === 'ok'
              ? lock.entries.get(getLockKey(row.sourceId, row.name))
              : undefined;
          const hash = skillLockEntryString(entry, 'skillFolderHash');
          const installedCopy =
            isInstalledSkillSourceId(row.sourceId) && origin === 'installed';
          const cloudShare = await cloudShareOf(
            row,
            installedCopy
              ? service.readInstalledSkillForCloudCopy
              : service.readRawSkill,
            installedCopy
              ? (localId, remoteId): Promise<boolean> =>
                  installedFolderUnchanged(
                    localId,
                    remoteId,
                    service.fingerprintInstalledSkillForCloudCopy,
                  )
              : undefined,
          );
          return {
            entryId: skillEntryId({
              sourceId: row.sourceId,
              skillName: row.name,
            }),
            sourceId: row.sourceId,
            skillName: row.name,
            description: clip(row.description, 4096),
            source: clip(row.source, 1024),
            origin,
            installedAt: clip(row.installedAt, 64),
            updatedAt: clip(row.updatedAt, 64),
            updateAvailable: row.updateAvailable,
            version:
              entry === undefined
                ? null
                : {
                    skillFolderHash:
                      hash !== null && hash !== '' ? hash.slice(0, 128) : null,
                    skillPath: clip(
                      skillLockEntryString(entry, 'skillPath') ?? '',
                      4096,
                    ),
                  },
            ...(cloudShare === undefined ? {} : { cloudShare }),
          };
        }),
      );
    },

    async read(ref) {
      const { service } = await guard(ref, 'read');
      const data = succeeded(
        await call('read', () =>
          service.readSkillContent(ref.sourceId, ref.skillName),
        ),
        'read',
      );
      if (!data)
        throw refused(
          'skill-not-found',
          new SkillServiceResultError('Skill content unavailable.'),
        );
      const json: unknown = JSON.parse(JSON.stringify(data.frontmatter ?? {}));
      const { frontmatter, dropped } = wireFrontmatter(
        isPlainObject(json) ? json : {},
      );
      const body = clip(data.body, 2_000_000);
      return {
        frontmatter,
        body,
        truncated: dropped || body.length < data.body.length,
      };
    },

    async listFiles(ref) {
      const { service } = await guard(ref, 'filesList');
      const data = succeeded(
        await call('filesList', () =>
          service.listSkillFiles(ref.sourceId, ref.skillName),
        ),
        'filesList',
      );
      if (!data) throw refused(failureOf('filesList'), undefined);
      return { files: data.files, truncated: data.truncated };
    },

    async readFile(ref, filePath) {
      const { service } = await guard(ref, 'fileRead');
      const data = succeeded(
        await call('fileRead', () =>
          service.readSkillFile(ref.sourceId, ref.skillName, filePath),
        ),
        'fileRead',
      );
      if (!data) throw refused(failureOf('fileRead'), undefined);
      return {
        content: data.content,
        truncated: data.truncated,
        binary: data.binary,
      };
    },

    async discover(source) {
      const { service } = await deps();
      const data = succeeded(
        await call('discover', () => service.fetchAvailable(source)),
        'discover',
      );
      if (!data) throw refused(failureOf('discover'), undefined);
      return {
        source: data.source,
        skills: data.skills.slice(0, 5000).map((skill) => ({
          name: skill.name,
          description: clip(skill.description, 4096),
          sourcePath: skill.sourcePath,
        })),
        riskInfo: data.riskInfo,
        hasMarketplace: data.hasMarketplace,
        truncated: data.skills.length > 5000,
      };
    },

    install: () => Promise.reject(new Error(SERVED_BY_DAEMON)),
    update: () => Promise.reject(new Error(SERVED_BY_DAEMON)),
    remove: () => Promise.reject(new Error(SERVED_BY_DAEMON)),
    saveCustom: () => Promise.reject(new Error(SERVED_BY_DAEMON)),
    checkUpdates: () => Promise.reject(new Error(SERVED_BY_DAEMON)),
  };
}
