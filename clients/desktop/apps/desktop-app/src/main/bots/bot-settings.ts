import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  BOT_SHARE_SCOPES,
  isSharedBotDocument,
  sharedBotIdForCreateKey,
  type CreateSharedBotBody,
} from '@canopy/protocol/bots';
import {
  APP_ADVISOR_BOT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { isUuid } from '@canopy/protocol/uuid';
import type {
  ChatTabPluginSelections,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import { normalizeSettings } from '../lib/app-advisor-workspace';
import { getCustomBotSettingsFilePath } from '../lib/paths';
import { isErrnoException, isRecord } from '../lib/type-guards';
import {
  assertCustomBotHomeAvailable,
  assertCustomBotHomeAvailableForShareRecord,
  customHomeQueue,
  guardCustomBotStorage,
  type BotHomeAvailabilityOptions,
} from './bot-home';

/**
 * A custom Bot's `settings.json` (BOTS-03), beside its home in
 * `app-workspaces/bot--<ulid>/`, out of its agents' reach.
 *
 * - `definition` is what a later Bot Template copies: the plugin selections
 *   (references only, no secret values) under their own
 *   {@link BOT_DEFINITION_VERSION}.
 * - The retention fields are instance state, normalized as the
 *   Orchestrator's own `settings.json`.
 *
 * The default Bot keeps its files where they are: its plugin selections stay
 * in `appAdvisorPluginSelections` and its retention in the Orchestrator's
 * `settings.json`. {@link readBotTurnPluginSelections} is the one accessor for
 * either.
 */

/** The only definition version this build reads and writes. */
export const BOT_DEFINITION_VERSION = 1;

export interface BotSettingsFile {
  readonly version: 1;
  readonly archiveRetentionDays: number | null;
  readonly autoArchiveDays: number | null;
  readonly definition: {
    readonly definitionVersion: typeof BOT_DEFINITION_VERSION;
    readonly pluginSelections: ChatTabPluginSelections;
  };
  /**
   * CAN-9525: this Bot's cloud share, when the person shared it from this
   * computer. Instance state: a Bot Template never copies it.
   */
  readonly share: BotShareRecord | null;
}

export type BotShareAudience = 'team' | 'organization' | 'public';

export interface BotShareRecord {
  /** The server's shared Bot id, not this Bot's id. */
  readonly sharedBotId: string;
  readonly audience: BotShareAudience;
  /** The server's content hash of the last published version. */
  readonly publishedContentHash: string;
  /** The public link's id, for `public` only. */
  readonly externalId: string | null;
  readonly publishedAt: string;
  /** Whether the last published version carried the Bot's plugins. */
  readonly includePlugins: boolean;
  /**
   * The cloud account that published it. Only that account can change or
   * stop the share, and only its 404 proves the share is gone. Null for a
   * record from an earlier build: then a 404 never clears it.
   */
  readonly accountId: string | null;
  /**
   * CAN-9525 rule U: the audience an update was sent to, saved before the
   * update. The cloud's answer clears it, and a definite refusal restores
   * the record as it was; it stays only when the outcome is unknown (a
   * lost reply), and `audience` may then be out of date.
   */
  readonly pendingAudience: BotShareAudience | null;
  /**
   * CAN-9525 rule Q: a create whose outcome isn't known yet. Saved before
   * the create is sent, with `sharedBotId` set to the id the keyed create
   * gives it, and cleared by the record of the share the cloud answered
   * with. Rule Q″: it is never sent again. Until it is cleared, every share
   * operation first fences its key (`DELETE /bots/keyed/<key>`), which
   * removes any share it made and stops it from ever landing; only the
   * fence's success clears it. A later Share makes a new create with a new
   * key.
   */
  readonly pendingCreate: BotSharePendingCreate | null;
}

export interface BotSharePendingCreate {
  /** The create key (a UUID) the create was sent with. */
  readonly key: string;
  /** The create as it was sent, after the person reviewed and screened it. */
  readonly body: CreateSharedBotBody;
}

/**
 * The share record as Stop sharing reads it: `read` only when the settings
 * were read and their share (or its absence) is well formed.
 */
export type BotShareCleanupRead =
  | { readonly status: 'read'; readonly share: BotShareRecord | null }
  /** The settings were read, but their share record is malformed. */
  | { readonly status: 'malformed_share' }
  /** The settings file couldn't be read or isn't valid JSON. */
  | { readonly status: 'unreadable' };

export type BotSettingsPatch = Partial<
  Pick<
    BotSettingsFile,
    'archiveRetentionDays' | 'autoArchiveDays' | 'share'
  > & {
    readonly pluginSelections: ChatTabPluginSelections;
  }
>;

const SHARE_AUDIENCES: readonly BotShareAudience[] = [
  'team',
  'organization',
  'public',
];

const sha1 = (data: Uint8Array): Uint8Array =>
  createHash('sha1').update(data).digest();

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

/** A stored share, or null when absent or unreadable (shown as not shared). */
function normalizeBotShare(value: unknown): BotShareRecord | null {
  if (!isRecord(value)) return null;
  const audience = SHARE_AUDIENCES.find(
    (candidate) => candidate === value.audience,
  );
  const externalId = nonEmptyString(value.externalId) ? value.externalId : null;
  const pendingAudience =
    value.pendingAudience === undefined || value.pendingAudience === null
      ? null
      : SHARE_AUDIENCES.find(
          (candidate) => candidate === value.pendingAudience,
        );
  // A missing or null account is a record from an earlier build; any other
  // value that isn't an account id is damage, never "no account".
  const accountId =
    value.accountId === undefined || value.accountId === null
      ? null
      : nonEmptyString(value.accountId)
        ? value.accountId
        : undefined;
  if (
    audience === undefined ||
    pendingAudience === undefined ||
    accountId === undefined ||
    !nonEmptyString(value.sharedBotId) ||
    !nonEmptyString(value.publishedContentHash) ||
    !nonEmptyString(value.publishedAt)
  )
    return null;
  const pendingCreate =
    value.pendingCreate === undefined || value.pendingCreate === null
      ? null
      : normalizePendingCreate(value.pendingCreate);
  if (pendingCreate === undefined) return null;
  // A pending create names its share only through the publishing account
  // and its key (the fence sends the key alone), so a record whose stored
  // id isn't the one they derive is damage, never something Stop fences.
  if (
    pendingCreate !== null &&
    (accountId === null ||
      sharedBotIdForCreateKey(accountId, pendingCreate.key, sha1) !==
        value.sharedBotId)
  )
    return null;
  return {
    sharedBotId: value.sharedBotId,
    audience,
    publishedContentHash: value.publishedContentHash,
    externalId: audience === 'public' ? externalId : null,
    publishedAt: value.publishedAt,
    includePlugins: value.includePlugins !== false,
    accountId,
    pendingAudience,
    pendingCreate,
  };
}

/** Rule Q: a stored pending create, or undefined when it is damaged. */
function normalizePendingCreate(
  value: unknown,
): BotSharePendingCreate | undefined {
  if (
    !isRecord(value) ||
    typeof value.key !== 'string' ||
    !isUuid(value.key) ||
    !isRecord(value.body)
  )
    return undefined;
  const { bot, shareScope, teamId, organizationId } = value.body;
  const scope = BOT_SHARE_SCOPES.find((candidate) => candidate === shareScope);
  if (
    !isSharedBotDocument(bot) ||
    scope === undefined ||
    (teamId !== undefined && !nonEmptyString(teamId)) ||
    (organizationId !== undefined && !nonEmptyString(organizationId))
  )
    return undefined;
  return {
    key: value.key,
    body: {
      bot,
      shareScope: scope,
      ...(typeof teamId === 'string' ? { teamId } : {}),
      ...(typeof organizationId === 'string' ? { organizationId } : {}),
    },
  };
}

/**
 * A Bot definition written by a newer build. Its turns and settings saves
 * are refused rather than dropping fields this build cannot read.
 */
export class BotDefinitionVersionError extends Error {
  readonly reason = 'unsupported_definition_version';

  constructor(readonly definitionVersion: unknown) {
    super(
      'This Bot was set up by a newer version of the app. Update the app to use it.',
    );
    this.name = 'BotDefinitionVersionError';
  }
}

/**
 * CAN-9525 rule U: a settings file that can't be read may hold a live share
 * record, so no save writes over it. The person can still Delete anyway or
 * Archive anyway, which leaves the file as it is.
 */
export class BotSettingsUnreadableError extends Error {
  readonly reason = 'settings_unreadable';

  constructor() {
    super(
      'Couldn’t read this Bot’s settings file, so nothing was saved. Try again.',
    );
    this.name = 'BotSettingsUnreadableError';
  }
}

/**
 * Normalize a stored value. A missing or unreadable file, or one with no
 * `definition`, reads as the defaults (no plugins, no retention). A
 * `definition` with another version throws {@link BotDefinitionVersionError}.
 */
export function normalizeBotSettings(value: unknown): BotSettingsFile {
  const retention = normalizeSettings(value);
  const definition: Record<string, unknown> =
    isRecord(value) && isRecord(value.definition) ? value.definition : {};
  if (
    definition.definitionVersion !== undefined &&
    definition.definitionVersion !== BOT_DEFINITION_VERSION
  )
    throw new BotDefinitionVersionError(definition.definitionVersion);
  return {
    version: 1,
    archiveRetentionDays: retention.archiveRetentionDays ?? null,
    autoArchiveDays: retention.autoArchiveDays ?? null,
    definition: {
      definitionVersion: BOT_DEFINITION_VERSION,
      pluginSelections: normalizePluginSelections(definition.pluginSelections),
    },
    share: normalizeBotShare(isRecord(value) ? value.share : undefined),
  };
}

/** The settings file's text, or null when there is none yet. */
async function readSettingsText(botId: BotId): Promise<string | null> {
  try {
    return await readFile(getCustomBotSettingsFilePath(botId), 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  }
}

async function readStoredBotSettings(
  botId: BotId,
  strict = false,
): Promise<BotSettingsFile> {
  const raw = await readSettingsText(botId);
  if (raw === null) return normalizeBotSettings(undefined);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // As the Orchestrator's settings: an unreadable file reads as defaults,
    // except for a strict read (the purge of a deleted Bot).
    if (strict) throw error;
    parsed = undefined;
  }
  return normalizeBotSettings(parsed);
}

/** A custom Bot's settings. The Bot must be active and its folder link-free. */
export async function readBotSettings(botId: BotId): Promise<BotSettingsFile> {
  await assertCustomBotHomeAvailable(botId);
  return customHomeQueue(botId)(() => readStoredBotSettings(botId));
}

/**
 * BOTS-27 (D6): a custom Bot's settings for its archive (retention), read
 * only. Unlike {@link readBotSettings}, an archived or deleted Bot passes,
 * so a delete can archive its Tasks and the purge can time it out.
 */
export async function readBotSettingsForArchive(
  botId: BotId,
  options?: { readonly strictRead?: boolean },
): Promise<BotSettingsFile> {
  await guardCustomBotStorage(projectIdForBotId(botId), [
    getCustomBotSettingsFilePath(botId),
  ]);
  return customHomeQueue(botId)(() =>
    readStoredBotSettings(botId, options?.strictRead === true),
  );
}

/**
 * CAN-9525 rule U: the share record for Stop sharing, read only. An active
 * or archived Bot passes (a delete that stopped partway has archived it).
 * Unlike the lenient reads, an unreadable file or a malformed share record
 * is reported, never read as "not shared".
 */
export async function readBotShareForCleanup(
  botId: BotId,
): Promise<BotShareCleanupRead> {
  const filePath = getCustomBotSettingsFilePath(botId);
  try {
    await guardCustomBotStorage(projectIdForBotId(botId), [filePath]);
  } catch (error) {
    // The guard's own filesystem check failing (the Bot's folder can't be
    // read) leaves the share unknown, like the file read below. Its
    // containment and lifecycle refusals stay refusals.
    if (isErrnoException(error)) return { status: 'unreadable' };
    throw error;
  }
  return customHomeQueue(botId)(async (): Promise<BotShareCleanupRead> => {
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT')
        return { status: 'read', share: null };
      return { status: 'unreadable' };
    }
    return parseBotShareForCleanup(raw);
  });
}

/** The share record in a settings file's text, as Stop sharing reads it. */
export function parseBotShareForCleanup(raw: string): BotShareCleanupRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'unreadable' };
  }
  if (!isRecord(parsed)) return { status: 'unreadable' };
  if (parsed.share === undefined || parsed.share === null)
    return { status: 'read', share: null };
  const share = normalizeBotShare(parsed.share);
  return share === null
    ? { status: 'malformed_share' }
    : { status: 'read', share };
}

/**
 * CAN-9525 rule U: `patch` over the settings file's text (null when there is
 * none yet), as `updateBotSettings` writes it. The share record stays
 * exactly as stored unless `patch.share` sets it: a malformed record is
 * copied through unchanged, and a file that can't be read is never written
 * over ({@link BotSettingsUnreadableError}). Only an explicit `share` (Stop
 * sharing, Forget this share) replaces a damaged record.
 */
export function botSettingsForWrite(
  raw: string | null,
  patch: BotSettingsPatch,
): { readonly settings: BotSettingsFile; readonly text: string } {
  const shareRead: BotShareCleanupRead =
    raw === null
      ? { status: 'read', share: null }
      : parseBotShareForCleanup(raw);
  if (shareRead.status === 'unreadable') throw new BotSettingsUnreadableError();
  // The share read parsed `raw` as a JSON object.
  const stored: unknown = raw === null ? undefined : JSON.parse(raw);
  const current = normalizeBotSettings(stored);
  const settings = normalizeBotSettings({
    version: 1,
    archiveRetentionDays:
      patch.archiveRetentionDays !== undefined
        ? patch.archiveRetentionDays
        : current.archiveRetentionDays,
    autoArchiveDays:
      patch.autoArchiveDays !== undefined
        ? patch.autoArchiveDays
        : current.autoArchiveDays,
    definition: {
      definitionVersion: BOT_DEFINITION_VERSION,
      pluginSelections:
        patch.pluginSelections ?? current.definition.pluginSelections,
    },
    share: patch.share !== undefined ? patch.share : current.share,
  });
  const written =
    patch.share === undefined &&
    shareRead.status === 'malformed_share' &&
    isRecord(stored)
      ? { ...settings, share: stored.share }
      : settings;
  return { settings, text: `${JSON.stringify(written, null, 2)}\n` };
}

/**
 * Apply `patch` to a custom Bot's settings and write them atomically (a temp
 * file renamed over the old one), serialized with the Bot's other folder I/O.
 * The settings file's only writer; see {@link botSettingsForWrite}.
 */
export async function updateBotSettings(
  botId: BotId,
  patch: BotSettingsPatch,
  options?: BotHomeAvailabilityOptions,
): Promise<BotSettingsFile> {
  return writeBotSettings(botId, patch, () =>
    assertCustomBotHomeAvailable(botId, options),
  );
}

/**
 * CAN-9525 rule N: save the share record of a cloud share write that
 * landed, or put one back after a refused or undone write. The same write as
 * {@link updateBotSettings} with only `share` changed, and every check but
 * the Labs gate ({@link assertCustomBotHomeAvailableForShareRecord}): the
 * cloud call already happened, so the record must follow it even when Bots
 * were turned off meanwhile. Forward effects use `updateBotSettings`.
 */
export async function recordBotShare(
  botId: BotId,
  share: BotShareRecord | null,
  options?: BotHomeAvailabilityOptions,
): Promise<BotSettingsFile> {
  return writeBotSettings(botId, { share }, () =>
    assertCustomBotHomeAvailableForShareRecord(botId, options),
  );
}

async function writeBotSettings(
  botId: BotId,
  patch: BotSettingsPatch,
  assertAvailable: () => Promise<unknown>,
): Promise<BotSettingsFile> {
  return customHomeQueue(botId)(async () => {
    await assertAvailable();
    let raw: string | null;
    try {
      raw = await readSettingsText(botId);
    } catch {
      throw new BotSettingsUnreadableError();
    }
    const { settings, text } = botSettingsForWrite(raw, patch);
    const filePath = getCustomBotSettingsFilePath(botId);
    await mkdir(dirname(filePath), { recursive: true });
    // The folder may have been created just now: check it again before writing.
    await assertAvailable();
    const tempPath = join(dirname(filePath), `.settings-${randomUUID()}.tmp`);
    try {
      await writeFile(tempPath, text, { encoding: 'utf8', flag: 'wx' });
      await rename(tempPath, filePath);
    } catch (error) {
      await rm(tempPath, { force: true });
      throw error;
    }
    return settings;
  });
}

/**
 * The plugin selections a Bot's turn uses when the chat names none: the
 * Orchestrator's `appAdvisorPluginSelections` for the default Bot, the
 * custom Bot's own `settings.json` otherwise.
 */
export async function readBotTurnPluginSelections(
  botId: BotId,
  preferences: Pick<PreferencesData, 'appAdvisorPluginSelections'>,
): Promise<ChatTabPluginSelections> {
  if (botId === APP_ADVISOR_BOT_ID)
    return preferences.appAdvisorPluginSelections;
  return (await readBotSettings(botId)).definition.pluginSelections;
}
