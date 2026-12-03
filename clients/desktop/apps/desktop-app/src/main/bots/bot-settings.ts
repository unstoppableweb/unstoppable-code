import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  APP_ADVISOR_BOT_ID,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type {
  ChatTabPluginSelections,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import { normalizeSettings } from '../lib/app-advisor-workspace';
import { getCustomBotSettingsFilePath } from '../lib/paths';
import { isErrnoException, isRecord } from '../lib/type-guards';
import {
  assertCustomBotHomeAvailable,
  customHomeQueue,
  guardCustomBotStorage,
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
}

export type BotSettingsPatch = Partial<
  Pick<BotSettingsFile, 'archiveRetentionDays' | 'autoArchiveDays'> & {
    readonly pluginSelections: ChatTabPluginSelections;
  }
>;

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
  };
}

async function readStoredBotSettings(
  botId: BotId,
  strict = false,
): Promise<BotSettingsFile> {
  let raw: string;
  try {
    raw = await readFile(getCustomBotSettingsFilePath(botId), 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT')
      return normalizeBotSettings(undefined);
    throw error;
  }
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
 * Apply `patch` to a custom Bot's settings and write them atomically (a temp
 * file renamed over the old one), serialized with the Bot's other folder I/O.
 */
export async function updateBotSettings(
  botId: BotId,
  patch: BotSettingsPatch,
): Promise<BotSettingsFile> {
  return customHomeQueue(botId)(async () => {
    await assertCustomBotHomeAvailable(botId);
    const current = await readStoredBotSettings(botId);
    const next = normalizeBotSettings({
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
    });
    const filePath = getCustomBotSettingsFilePath(botId);
    await mkdir(dirname(filePath), { recursive: true });
    // The folder may have been created just now: check it again before writing.
    await assertCustomBotHomeAvailable(botId);
    const tempPath = join(dirname(filePath), `.settings-${randomUUID()}.tmp`);
    try {
      await writeFile(tempPath, `${JSON.stringify(next, null, 2)}\n`, {
        encoding: 'utf8',
        flag: 'wx',
      });
      await rename(tempPath, filePath);
    } catch (error) {
      await rm(tempPath, { force: true });
      throw error;
    }
    return next;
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
