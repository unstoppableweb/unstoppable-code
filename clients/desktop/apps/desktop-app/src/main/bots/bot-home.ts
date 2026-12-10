import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { createSerialQueue } from '@canopy/core-runtime/node/w5/file-store';
import {
  assertMemoryPathContained,
  MemoryPathNotContainedError,
} from '@canopy/memory-store/memory-files';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  botIdForProjectId,
  isBotProjectId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import type { BotRecord } from '@canopy/protocol/canopy-core';
import type {
  AppAdvisorClaudeMdLoadResponse,
  AppAdvisorClaudeMdSaveRequest,
  AppAdvisorClaudeMdSaveResponse,
} from '@canopy/desktop-shared/types';
import {
  ensureAppAdvisorHomeScaffold,
  readAppAdvisorClaudeMd,
  saveAppAdvisorClaudeMd,
} from '../lib/app-advisor-workspace';
import {
  loadManagedInstructionPair,
  saveManagedInstructionPair,
  scaffoldManagedInstructionPair,
} from '../lib/chat-project-instructions';
import {
  getAppAdvisorHomeDir,
  getAppWorkspacesRootDir,
  getCustomBotHomeDir,
  getCustomBotInstructionSaveFilePath,
} from '../lib/paths';
import { syncDirectory } from '../lib/atomic-file';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isErrnoException } from '../lib/type-guards';
import { renderBotDefaultInstructions } from './default-instructions';
import { isBotsExperimentEnabled } from './gate';
import { getBotRegistryStore } from './registry-store';

/**
 * A Bot's own home for its chat turns (BOTS-03): the turn's cwd, so every
 * harness reads that Bot's own `AGENTS.md` / `CLAUDE.md`.
 *
 * - The default Bot keeps the Orchestrator home and its scaffold unchanged:
 *   `CLAUDE.md` stays its real file (the flip waits for decision D19/N1).
 * - A custom Bot gets `app-workspaces/bot--<ulid>/home` with a real
 *   `AGENTS.md` and `CLAUDE.md` as the alias (a copy on Windows when no link
 *   can be made). The scaffold goes through the managed instruction pair
 *   (`chat-project-instructions.ts`), which accepts either direction and
 *   never removes or replaces a real instructions file.
 *
 * A custom Bot's chat turn, its Claude terminal and its directory
 * projections (`resolveWorktreeCwd` and everything built on it: file
 * browser, file saves, terminals, the tool cwd) use the custom home, through
 * `getBotHomeDirForProjectId`. Attachments, notes and prompts still use the
 * Orchestrator home; their writers run the entry guard (CAN-7448).
 * Every Bot-folder entry (BOTS-49) passes {@link guardCustomBotProjectEntry}
 * or {@link guardBotOwnedPath} through `bot-entry-guard.ts` before its effect,
 * and the Bot's own app storage passes {@link guardCustomBotStorage}.
 */

/**
 * A custom Bot turn or entry refused before any effect: the `bots`
 * experiment is off, the registry does not list the Bot as an active custom
 * Bot, or its folder, or a path the entry uses, holds a link or leads
 * outside the Bot's folder.
 */
export class BotHomeUnavailableError extends Error {
  readonly reason:
    | 'experiment_off'
    | 'unknown_bot'
    | 'archived'
    | 'not_contained';

  constructor(
    reason: 'experiment_off' | 'unknown_bot' | 'archived' | 'not_contained',
  ) {
    super(
      reason === 'experiment_off'
        ? 'Bots are turned off in Labs.'
        : reason === 'unknown_bot'
          ? "This Bot doesn't exist or was deleted."
          : reason === 'archived'
            ? 'This Bot is archived.'
            : "This Bot's folder contains a link, or the path is outside the Bot's folder. Remove the link and try again.",
    );
    this.name = 'BotHomeUnavailableError';
    this.reason = reason;
  }
}

/** The custom Bot behind `projectId`, or null for the default Bot. */
function customBotIdForProjectId(projectId: string): BotId | null {
  const botId = botIdForProjectId(projectId);
  if (botId === null) throw new Error(`${projectId} is not a Bot project.`);
  return botId === APP_ADVISOR_BOT_ID ? null : botId;
}

async function assertCustomBotActive(
  botId: BotId,
  allowArchived = false,
  allowDeleted = false,
  checkLabsGate = true,
): Promise<BotRecord> {
  if (checkLabsGate && !isBotsExperimentEnabled())
    throw new BotHomeUnavailableError('experiment_off');
  const store = getBotRegistryStore();
  await store.loadForRead();
  const record = store.snapshot().find((entry) => entry.botId === botId);
  if (record?.kind !== 'custom' || (record.deletedAt !== null && !allowDeleted))
    throw new BotHomeUnavailableError('unknown_bot');
  // BOTS-56: from the moment an archive starts, the Bot starts nothing new.
  if (record.archive !== undefined && !allowArchived)
    throw new BotHomeUnavailableError('archived');
  return record;
}

/**
 * CAN-9525 (rule Z): loads the registry, then returns a synchronous check
 * of the custom Bot's lifecycle as the registry holds it at the moment the
 * check runs: the refusal reason, or null while the Bot is active. A share
 * write runs it after its last await, so an archive or delete that started
 * during any of its awaited reads is seen.
 */
export async function customBotLifecycleProbe(): Promise<
  (botId: BotId) => 'unknown_bot' | 'archived' | null
> {
  const store = getBotRegistryStore();
  await store.loadForRead();
  return (botId) => {
    const record = store.snapshot().find((entry) => entry.botId === botId);
    if (record?.kind !== 'custom' || record.deletedAt !== null)
      return 'unknown_bot';
    return record.archive === undefined ? null : 'archived';
  };
}

/**
 * The Bot's folder and its home are real directories, or missing: no link
 * (a junction on Windows) from `app-workspaces` down, so the app never
 * scaffolds or runs a turn through a link an agent left in the folder.
 */
async function assertCustomBotFolderLinkFree(botId: BotId): Promise<void> {
  const home = getCustomBotHomeDir(botId);
  for (const path of [dirname(home), home]) {
    try {
      const entry = await lstat(path);
      if (entry.isSymbolicLink() || !entry.isDirectory())
        throw new BotHomeUnavailableError('not_contained');
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return;
      throw error;
    }
  }
}

/**
 * The read-only checks before any turn read: a custom Bot must be active
 * and its folder link-free. The default Bot is never gated. Returns the
 * turn's Bot.
 */
export async function assertBotTurnHomeAvailable(
  projectId: string,
): Promise<BotId> {
  const botId = customBotIdForProjectId(projectId);
  if (botId === null) return APP_ADVISOR_BOT_ID;
  await assertCustomBotHomeAvailable(botId);
  return botId;
}

export interface BotHomeAvailabilityOptions {
  /**
   * CAN-9525: an archived Bot passes too. Only for cleanup that starts
   * nothing, such as clearing a stopped share's record during a delete.
   */
  readonly allowArchived?: boolean;
}

/** A custom Bot is active and its folder link-free: before any read or write of it. */
export async function assertCustomBotHomeAvailable(
  botId: BotId,
  options?: BotHomeAvailabilityOptions,
): Promise<BotRecord> {
  const record = await assertCustomBotActive(
    botId,
    options?.allowArchived === true,
  );
  await assertCustomBotFolderLinkFree(botId);
  return record;
}

/**
 * CAN-9525 rule N: {@link assertCustomBotHomeAvailable} without the Labs
 * gate; the Bot must still exist (active, or archived when allowed) and its
 * folder be link-free. Only for `recordBotShare`, the settings write that
 * records a cloud share write that already landed, or undoes one: Bots
 * turned off in Labs while that cloud call was in flight must not leave the
 * record disagreeing with the cloud.
 */
export async function assertCustomBotHomeAvailableForShareRecord(
  botId: BotId,
  options?: BotHomeAvailabilityOptions,
): Promise<BotRecord> {
  const record = await assertCustomBotActive(
    botId,
    options?.allowArchived === true,
    false,
    false,
  );
  await assertCustomBotFolderLinkFree(botId);
  return record;
}

const customHomeQueues = new Map<BotId, ReturnType<typeof createSerialQueue>>();

/** One queue per custom Bot folder: home scaffold, settings and instruction I/O. */
export function customHomeQueue(
  botId: BotId,
): ReturnType<typeof createSerialQueue> {
  let queue = customHomeQueues.get(botId);
  if (!queue) {
    queue = createSerialQueue();
    customHomeQueues.set(botId, queue);
  }
  return queue;
}

interface ScaffoldedCustomBotHome {
  home: string;
  /** The Bot's default instructions, written only where none exist. */
  defaultInstructions: string;
}

async function scaffoldCustomBotHome(
  botId: BotId,
): Promise<ScaffoldedCustomBotHome> {
  const record = await assertCustomBotHomeAvailable(botId);
  const defaultInstructions = renderBotDefaultInstructions(record);
  const home = getCustomBotHomeDir(botId);
  await mkdir(home, { recursive: true });
  // The checks run again after the folder exists, before any file effect.
  await assertCustomBotFolderLinkFree(botId);
  const [agents, claude] = await Promise.all(
    ['AGENTS.md', 'CLAUDE.md'].map((name) =>
      lstat(join(home, name)).catch((error: unknown) => {
        if (isErrnoException(error) && error.code === 'ENOENT') return null;
        throw error;
      }),
    ),
  );
  if (!agents && !claude) {
    // A new home: AGENTS.md is the real file. Exclusive creation never
    // replaces an entry that appeared meanwhile, and never follows a link.
    try {
      await writeFile(join(home, 'AGENTS.md'), defaultInstructions, {
        encoding: 'utf8',
        flag: 'wx',
      });
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'EEXIST') throw error;
    }
  }
  // Pairs whichever real file exists with its alias; never removes or
  // replaces a real file, whichever direction an older or newer build left.
  await scaffoldManagedInstructionPair(home, defaultInstructions);
  return { home, defaultInstructions };
}

/**
 * The home a Bot's chat turn runs in, scaffolded when missing. Call it only
 * after the dispatch is validated and authorized: it writes. The default Bot
 * keeps the Orchestrator scaffold unchanged.
 */
export async function ensureBotTurnHome(botId: BotId): Promise<string> {
  if (botId === APP_ADVISOR_BOT_ID) {
    await ensureAppAdvisorHomeScaffold();
    return getAppAdvisorHomeDir();
  }
  return customHomeQueue(botId)(
    async () => (await scaffoldCustomBotHome(botId)).home,
  );
}

/**
 * The home of a Bot just created, scaffolded with its default instructions
 * (BOTS-05). Never fails the creation: a refusal or I/O error is logged and
 * the Bot's first instructions read or turn scaffolds the same home.
 */
export async function scaffoldNewBotHome(botId: BotId): Promise<void> {
  if (botId === APP_ADVISOR_BOT_ID) return;
  try {
    await ensureBotTurnHome(botId);
  } catch (error) {
    try {
      logMainProcessWarn(
        `[bots] The new Bot's home could not be prepared yet: ${error instanceof Error ? error.name : 'unknown error'}.`,
      );
    } catch {
      // A logging failure must not fail the creation.
    }
  }
}

/**
 * A Bot's instructions for its editor (BOTS-03). A custom Bot reads and
 * writes its `AGENTS.md`; Claude reads the same text through the
 * `CLAUDE.md` alias. Where the platform made the alias a copy (Windows
 * without link rights), the same save rewrites both files, with a receipt
 * that finishes an interrupted copy save on the next read. The default Bot
 * keeps the Orchestrator's instructions I/O unchanged (`CLAUDE.md` stays its
 * real file until the D19 flip).
 */
export async function readBotInstructions(
  botId: BotId,
): Promise<AppAdvisorClaudeMdLoadResponse> {
  if (botId === APP_ADVISOR_BOT_ID) return readAppAdvisorClaudeMd();
  return customHomeQueue(botId)(async () => {
    const { home, defaultInstructions } = await scaffoldCustomBotHome(botId);
    return loadManagedInstructionPair(
      home,
      defaultInstructions,
      getCustomBotInstructionSaveFilePath(botId),
    );
  });
}

/**
 * Save a Bot's instructions; the request's revision must match the last
 * read. The Bot's live chat sessions then restart at their next turn, so
 * that turn follows the saved text (CAN-8696).
 */
export async function saveBotInstructions(
  botId: BotId,
  request: AppAdvisorClaudeMdSaveRequest,
): Promise<AppAdvisorClaudeMdSaveResponse> {
  const revision =
    botId === APP_ADVISOR_BOT_ID
      ? await saveAppAdvisorClaudeMd(request)
      : await customHomeQueue(botId)(async () =>
          saveManagedInstructionPair(
            (await scaffoldCustomBotHome(botId)).home,
            request,
            getCustomBotInstructionSaveFilePath(botId),
          ),
        );
  await reloadBotSessions(botId);
  return revision;
}

/**
 * Flushes a custom Bot's saved instructions so they survive power loss
 * (CAN-9527 Rule P): each instruction file that is a real file, then the
 * home that holds them and the Bot folder that holds the home. Rejects on
 * any failure, so a caller keeps its record of the unfinished save.
 */
export async function flushBotInstructionsDurably(botId: BotId): Promise<void> {
  await customHomeQueue(botId)(async () => {
    await assertCustomBotHomeAvailable(botId);
    const home = getCustomBotHomeDir(botId);
    for (const name of ['AGENTS.md', 'CLAUDE.md']) {
      const path = join(home, name);
      const info = await lstat(path).catch((error: unknown) => {
        if (isErrnoException(error) && error.code === 'ENOENT') return null;
        throw error;
      });
      // A link has no bytes of its own; its target is the other file.
      if (info?.isFile() !== true) continue;
      // Windows flushes only through a handle opened for writing.
      const file = await open(
        path,
        hostOperatingSystem() === 'win32' ? 'r+' : 'r',
      );
      try {
        await file.sync();
      } finally {
        await file.close();
      }
    }
    await syncDirectory(home);
    await syncDirectory(customBotFolder(botId));
  });
}

/** Deferred: the session manager loads the provider runtimes. */
async function reloadBotSessions(botId: BotId): Promise<void> {
  try {
    const { markBotSessionsForInstructionsChange } =
      await import('../agents/session-manager');
    markBotSessionsForInstructionsChange(projectIdForBotId(botId));
  } catch (error) {
    logMainProcessWarn(
      `[bots] Saved instructions reach running chats at their next session: ${error instanceof Error ? error.name : 'unknown error'}.`,
    );
  }
}

/** The custom Bot's folder, `app-workspaces/bot--<ulid>`, around its home. */
function customBotFolder(botId: BotId): string {
  return dirname(getCustomBotHomeDir(botId));
}

/**
 * Every existing component of `target` below the Bot's folder is a real
 * file or directory (never a link or junction), and the deepest existing one
 * resolves inside the folder. Missing components pass, so a write may create
 * them.
 */
async function assertBotFolderPathContained(
  folder: string,
  target: string,
): Promise<void> {
  try {
    await assertMemoryPathContained(folder, target);
  } catch (error) {
    if (error instanceof MemoryPathNotContainedError)
      throw new BotHomeUnavailableError('not_contained');
    throw error;
  }
}

/**
 * The entry guard of a Bot project (BOTS-49). For a custom Bot, before the
 * entry's effect (a read, a process with a Bot path as cwd, a write or a
 * copy out): the Bot must be active with the `bots` experiment on, its
 * folder and home link-free (the same check as a chat turn), and each of
 * `targets` contained in its folder. The default Bot, and every other
 * project, returns at once.
 */
export async function guardCustomBotProjectEntry(
  projectId: string,
  targets: readonly string[] = [],
): Promise<void> {
  const botId = botIdForProjectId(projectId);
  if (botId === null || botId === APP_ADVISOR_BOT_ID) return;
  await assertCustomBotHomeAvailable(botId);
  const folder = customBotFolder(botId);
  for (const target of targets)
    await assertBotFolderPathContained(folder, target);
}

/**
 * The guard of a custom Bot's own app storage under its folder (CAN-7448):
 * chat state, the Work Entry registry, approvals and per-entry data. Like
 * {@link guardCustomBotProjectEntry}, except that an archived Bot passes:
 * its chats stay readable, and the archive's own stops still commit what
 * the running turns leave. A deleted Bot (BOTS-27, D6) passes too: its
 * archived entries stay listed, restorable and purgeable until the purge
 * removes its folder. Starting anything new is refused at the entries that
 * start it. The default Bot, and every other project, returns at once.
 */
export async function guardCustomBotStorage(
  projectId: string,
  targets: readonly string[],
): Promise<void> {
  const botId = botIdForProjectId(projectId);
  if (botId === null || botId === APP_ADVISOR_BOT_ID) return;
  await assertCustomBotActive(botId, true, true);
  await assertCustomBotFolderLinkFree(botId);
  const folder = customBotFolder(botId);
  for (const target of targets)
    await assertBotFolderPathContained(folder, target);
}

/** The custom Bot project whose folder under `root` holds `path`, or null. */
function customBotFolderProjectOf(root: string, path: string): string | null {
  const fromRoot = relative(resolve(root), resolve(path));
  if (fromRoot === '' || fromRoot.startsWith('..') || isAbsolute(fromRoot))
    return null;
  const [folder] = fromRoot.split(sep);
  return folder !== undefined &&
    folder !== APP_ADVISOR_PROJECT_ID &&
    isBotProjectId(folder)
    ? folder
    : null;
}

/** `path` with its deepest existing component resolved through links. */
async function realLocationOf(path: string): Promise<string> {
  let existing = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(await realpath(existing), ...rest);
    } catch (error) {
      const parent = dirname(existing);
      if (!isErrnoException(error) || parent === existing) return resolve(path);
      rest.unshift(basename(existing));
      existing = parent;
    }
  }
}

/**
 * BOTS-27 (D6): the guard of an archive capture out of a custom Bot's
 * folder into its own archive. Like {@link guardBotEntryPaths}, except
 * that an archived Bot passes, so a delete can move the Tasks of the Bot it
 * archived into the normal archive; a deleted Bot does not. A path in
 * another Bot's folder, or one that reaches a Bot folder through a link, is
 * refused; a path outside every Bot folder is unchanged.
 */
export async function guardCustomBotArchiveCapture(
  projectId: string,
  paths: readonly string[],
): Promise<void> {
  const botId = botIdForProjectId(projectId);
  if (botId === null || botId === APP_ADVISOR_BOT_ID) return;
  await assertCustomBotActive(botId, true);
  await assertCustomBotFolderLinkFree(botId);
  const folder = customBotFolder(botId);
  const root = getAppWorkspacesRootDir();
  for (const path of paths) {
    const absolutePath = resolve(path);
    const named = customBotFolderProjectOf(root, absolutePath);
    if (named !== null) {
      if (named !== projectId)
        throw new BotHomeUnavailableError('not_contained');
      await assertBotFolderPathContained(folder, absolutePath);
      continue;
    }
    const reached = customBotFolderProjectOf(
      await realLocationOf(root),
      await realLocationOf(absolutePath),
    );
    if (reached !== null) throw new BotHomeUnavailableError('not_contained');
  }
}

/**
 * The entry guard of a stored or unscoped absolute path that carries no
 * project (a stored pipeline cwd, a bare file read). A path in a custom
 * Bot's folder, by its name, runs {@link guardCustomBotProjectEntry} for
 * that Bot with the path as its target. A path that reaches a custom Bot's
 * folder only through a link is refused once that Bot's own check passes.
 * Any other path, and the default Bot's folder, is unchanged. With
 * `ownerProjectId`, a path in another custom Bot's folder is refused too.
 * Returns the path to use.
 */
export async function guardBotOwnedPath(
  path: string,
  ownerProjectId?: string,
): Promise<string> {
  const root = getAppWorkspacesRootDir();
  const absolutePath = resolve(path);
  const named = customBotFolderProjectOf(root, absolutePath);
  if (named !== null) {
    if (ownerProjectId !== undefined && named !== ownerProjectId)
      throw new BotHomeUnavailableError('not_contained');
    await guardCustomBotProjectEntry(named, [absolutePath]);
    return absolutePath;
  }
  // Compare real locations on both sides: the data root itself may be
  // reached through a link (for example /var to /private/var on macOS).
  const reached = customBotFolderProjectOf(
    await realLocationOf(root),
    await realLocationOf(absolutePath),
  );
  if (reached === null) return path;
  await guardCustomBotProjectEntry(reached);
  throw new BotHomeUnavailableError('not_contained');
}
