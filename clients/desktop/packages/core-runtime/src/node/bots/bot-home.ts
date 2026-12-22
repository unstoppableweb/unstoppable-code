import { createHash, randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  botIdForProjectId,
  isBotProjectId,
  projectIdForBotId,
  projectIdForCustomBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  type BotRecord,
} from '@canopy/protocol/canopy-core/core/bots/record';
import {
  BOT_WORK_AT_ONCE_DEFAULT,
  BotActiveHoursSchema,
  DEFAULT_BOT_ACTIVE_HOURS,
  DEFAULT_BOT_SUGGESTIONS_PER_DAY,
  defaultBotActiveHours,
  normalizeBotWorkAtOnce,
  type BotActiveHours,
  type BotCheckInsSetting,
  type BotSuggestionsPerDay,
  type BotSettingsSaveParams,
  type BotSharedUpdateState,
  type BotTriggersGetResult,
  type BotWorkAtOnce,
} from '@canopy/protocol/canopy-core';
import { MAX_ARCHIVE_RETENTION_DAYS } from '@canopy/protocol/archive-retention';
import { parseBotMode, type BotMode } from '@canopy/protocol/bots/bot-mode';
import { parseBotModeIntroSeenAt } from '@canopy/protocol/bots/bot-mode-intro';
import {
  applyBotTriggerChange,
  botTriggerSettingsForStorage,
  isNewerBotTriggerSettings,
  parseBotTriggerSettings,
  type BotTriggerChange,
  type BotTriggerSettings,
} from '@canopy/protocol/bots/bot-triggers';
import {
  checkBotTemplateSnapshot,
  isBotTriggerChangeSuggested,
  parseBotTemplateProvenance,
  type BotTemplateProvenance,
} from '@canopy/protocol/bots/bot-templates';
import {
  BOT_SHARE_SCOPES,
  isSharedBotDocument,
  sharedBotIdForCreateKey,
  type CreateSharedBotBody,
} from '@canopy/protocol/bots';
import type {
  McpHttpAuthHandler,
  McpHttpAuthPreference,
} from '@canopy/protocol/mcp-servers';
import {
  readSelectionRefOwner,
  selectionRefOwnerKey,
  withSelectionRefOwner,
} from '@canopy/protocol/plugins';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import {
  isTryItCapabilityArray,
  normalizeTryItCapabilities,
} from '@canopy/protocol/try-it';
import { isUuid } from '@canopy/protocol/uuid';
import { CanopyOperationError } from '../../runtime/errors';
import { UnsupportedInstructionLayoutError } from '../workspace/instruction-files';
import { createSerialQueue } from '../w5/file-store';
import {
  renameBotFile,
  syncBotDirectory,
  withBotFileLock,
  writeBotFileAtomically,
  BotRegistryError,
  type BotRegistryFailure,
  type BotRegistryStore,
} from './registry-store';

export interface BotDefaultInstructionsInput {
  name: string;
  description: string | null;
}

const ORCHESTRATION_PARAGRAPHS = [
  'Work through projects, not in them. When a request needs changes to code or documents in a project, start or continue a task in that project with projects.create_task or projects.send_message, describe the outcome and how to check it, and watch it with a project chat watcher. Report back with links to the tasks and what they found.',
  "Use your own home folder only for notes, plans and reports. Do not edit files in a project's checkout yourself, and do not run its builds or tests directly; ask a task in that project to do it.",
  'Before starting work in a project you were not asked about, say which project and why, and wait for a yes.',
  'When you notice work that repeats (a check you run every week, a report the person asks for each Monday, a cleanup after every release), offer to set it up as a scheduled workflow. Say what it would run, when, and where, and create it only after a yes. Offer once per process; if the person declines, do not offer it again in this chat.',
  'When the person asks for something to happen repeatedly ("every morning", "each Friday", "after every release"), use a scheduled workflow, not a reminder or a long-running chat. By default, target the workflow back at yourself, so each run starts a new task in your workspace and you orchestrate it as usual. Target a project directly only for a single, self-contained task that needs no coordination.',
  'Before creating a workflow, list the workflows that already run in you and change an existing one instead of adding a near-duplicate.',
  'When someone asks for a new Bot or a change to one, read the existing Bots with bots.get first, then propose it with bots.propose; never describe settings for the person to copy by hand.',
] as const;

/** Control and bidirectional formatting characters. */
const UNSAFE_INSTRUCTION_CHARACTERS =
  /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

function quoteInstructionLine(value: string, maxLength: number): string {
  const line = value
    .replace(/\s+/g, ' ')
    .replace(UNSAFE_INSTRUCTION_CHARACTERS, '')
    .trim()
    .slice(0, maxLength)
    .trim();
  return JSON.stringify(line);
}

/** The instructions a new custom Bot starts with, as Markdown. */
export function renderBotDefaultInstructions(
  input: BotDefaultInstructionsInput,
): string {
  const intro = [
    `You are the Bot named ${quoteInstructionLine(input.name, BOT_NAME_MAX_LENGTH)}`,
  ];
  const description = input.description?.trim() ?? '';
  if (description.length > 0)
    intro.push(
      `Role description: ${quoteInstructionLine(description, BOT_DESCRIPTION_MAX_LENGTH)}`,
    );
  return `${[intro.join('\n'), ...ORCHESTRATION_PARAGRAPHS].join('\n\n')}\n`;
}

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
        ? "Bots aren't available."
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

/** Raised when `saveCustomBotInstructions` observes a stale revision. */
export class BotInstructionsConflictError extends Error {
  constructor(
    message = 'The instructions changed before your save completed. Reload and try again.',
  ) {
    super(message);
    this.name = 'BotInstructionsConflictError';
  }
}

export interface BotHomeAvailabilityOptions {
  /**
   * CAN-9525: an archived Bot passes too. Only for cleanup that starts
   * nothing, such as clearing a stopped share's record during a delete.
   */
  readonly allowArchived?: boolean;
}

export interface BotShareRecordOptions extends BotHomeAvailabilityOptions {
  /**
   * CAN-9808: a retained deleted Bot passes too, for clearing the record
   * only (`recordShare` with `null`), and only after the cloud confirmed the
   * share gone. The clear never creates the Bot's folder or settings file.
   */
  readonly allowDeleted?: boolean;
}

export interface BotInstructionsRead {
  readonly content: string;
  readonly revision: string;
}

export interface BotInstructionsSaveInput {
  readonly content: string;
  readonly revision: string;
}

export interface BotHomeServiceDependencies {
  readonly dataRoot: string;
  readonly store: Pick<BotRegistryStore, 'loadForRead' | 'snapshot'>;
  readonly isEnabled: () => boolean;
  readonly log?: (message: string, error?: unknown) => void;
  readonly onInstructionsSaved?: (botId: BotId) => Promise<void> | void;
  readonly platform?: NodeJS.Platform;
  readonly syncDirectory?: (directoryPath: string) => Promise<void>;
  /**
   * Optional test-only seam invoked between persisting the copy-save receipt
   * and rewriting the mirrored counterpart (`AGENTS.md`).
   */
  readonly beforeMirrorWrite?: () => Promise<void> | void;
}

export interface BotHomeService {
  readonly dataRoot: string;
  customBotFolder(botId: BotId): string;
  customBotHomeDir(botId: BotId): string;
  customBotSettingsFilePath(botId: BotId): string;
  /** CAN-10646: the default Bot's own Bot settings, beside the Orchestrator's. */
  defaultBotSettingsFilePath(): string;
  /** CAN-10646: the default Bot's settings are read and written with Bots on. */
  assertDefaultBotSettingsAvailable(): void;
  customHomeQueue(botId: BotId): ReturnType<typeof createSerialQueue>;
  assertCustomBotHomeAvailable(
    botId: BotId,
    options?: BotHomeAvailabilityOptions,
  ): Promise<BotRecord>;
  assertCustomBotHomeAvailableForShareRecord(
    botId: BotId,
    options?: BotShareRecordOptions,
  ): Promise<BotRecord>;
  customBotLifecycleProbe(): Promise<
    (botId: BotId) => 'unknown_bot' | 'archived' | null
  >;
  ensureCustomBotTurnHome(botId: BotId): Promise<string>;
  scaffoldNewCustomBotHome(botId: BotId): Promise<void>;
  readCustomBotInstructions(botId: BotId): Promise<BotInstructionsRead>;
  saveCustomBotInstructions(
    botId: BotId,
    request: BotInstructionsSaveInput,
  ): Promise<string>;
  flushCustomBotInstructionsDurably(botId: BotId): Promise<void>;
  guardCustomBotProjectEntry(
    projectId: string,
    targets?: readonly string[],
  ): Promise<void>;
  guardCustomBotStorage(
    projectId: string,
    targets: readonly string[],
  ): Promise<void>;
  guardCustomBotArchiveCapture(
    projectId: string,
    paths: readonly string[],
  ): Promise<void>;
  guardBotOwnedPath(path: string, ownerProjectId?: string): Promise<string>;
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

function isWithinDirectory(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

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

async function realLocationOf(path: string): Promise<string> {
  let existing = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(await realpath(existing), ...rest);
    } catch (error) {
      const parent = dirname(existing);
      if (errorCode(error) === undefined || parent === existing)
        return resolve(path);
      rest.unshift(basename(existing));
      existing = parent;
    }
  }
}

/**
 * Verifies every existing component of `target` below `folder` is a real
 * file or directory (never a link or junction), and the deepest existing one
 * resolves inside `folder`.
 */
export async function assertBotFolderPathContained(
  folder: string,
  target: string,
): Promise<void> {
  const resolvedFolder = resolve(folder);
  const resolvedTarget = resolve(target);
  if (!isWithinDirectory(resolvedFolder, resolvedTarget))
    throw new BotHomeUnavailableError('not_contained');

  let folderStat: Stats;
  try {
    folderStat = await lstat(resolvedFolder);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  }
  if (folderStat.isSymbolicLink() || !folderStat.isDirectory())
    throw new BotHomeUnavailableError('not_contained');

  const realFolder = await realpath(resolvedFolder);
  const rel = relative(resolvedFolder, resolvedTarget);
  if (rel === '') return;

  const parts = rel.split(sep).filter(Boolean);
  let cursor = resolvedFolder;
  for (const part of parts) {
    cursor = join(cursor, part);
    let entry: Stats;
    try {
      entry = await lstat(cursor);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return;
      throw error;
    }
    if (entry.isSymbolicLink())
      throw new BotHomeUnavailableError('not_contained');
    const realCursor = await realpath(cursor);
    if (!isWithinDirectory(realFolder, realCursor))
      throw new BotHomeUnavailableError('not_contained');
  }
}

type InstructionFileName = 'AGENTS.md' | 'CLAUDE.md';
const INSTRUCTION_NAMES: readonly InstructionFileName[] = [
  'AGENTS.md',
  'CLAUDE.md',
];

function sameInode(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function statIdentity(stats: Stats): string {
  return `${stats.dev}:${stats.ino}:${stats.nlink}:${stats.mode}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}

async function optionalLstat(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

function isLinkPermissionFallback(error: unknown): boolean {
  const code = errorCode(error);
  return (
    code === 'EPERM' ||
    code === 'EACCES' ||
    code === 'ENOTSUP' ||
    code === 'ENOSYS'
  );
}

interface ObservedInstructionEntry {
  readonly stats: Stats;
  readonly bytes?: Buffer;
  readonly link?: string;
}

interface ObservedInstructionPair {
  readonly rootStat: Stats | null;
  readonly entries: Record<
    InstructionFileName,
    ObservedInstructionEntry | undefined
  >;
  readonly primaryName: InstructionFileName;
  readonly counterpartName: InstructionFileName;
  readonly isHardLinkPair: boolean;
  readonly isCopyMirror: boolean;
  readonly divergent: boolean;
  readonly primaryBytes: Buffer | undefined;
  readonly content: string;
  readonly revision: string;
}

/**
 * Version 2 pending copy-save receipt, wire-compatible with
 * `chat-project-instructions.ts` (`instruction-save.json`).
 * Only a verified, synced primary (`CLAUDE.md`) write authorizes recovery of
 * `AGENTS.md` on the next load.
 */
function copySaveReceipt(
  root: Stats,
  primary: Stats,
  mirror: Stats,
  before: Buffer,
  after: Buffer,
): string {
  return JSON.stringify([
    2,
    [root.dev, root.ino, root.birthtimeMs],
    [primary.birthtimeMs, statIdentity(primary)],
    statIdentity(mirror),
    createHash('sha256').update(before).digest('hex'),
    createHash('sha256').update(after).digest('hex'),
  ]);
}

async function hasCopySaveReceipt(
  pendingPath: string,
  expected: string,
): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(
      pendingPath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    const code = errorCode(error);
    if (
      code === 'ENOENT' ||
      code === 'ELOOP' ||
      code === 'EACCES' ||
      code === 'EPERM'
    ) {
      return false;
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1) return false;
    const bytes = await handle.readFile();
    return bytes.equals(Buffer.from(expected, 'utf8'));
  } finally {
    await handle.close();
  }
}

/**
 * Rewrites a hard-linked `AGENTS.md`/`CLAUDE.md` pair in place to preserve the
 * shared inode. Because in-place write+truncate is not atomic, a crash mid-write
 * could leave a partial file; this is an intentional trade-off to avoid breaking
 * hard-linked pairs (copy-mirror pairs use atomic temp+rename + v2 receipt).
 */
async function writeInPlaceDurably(
  homeDir: string,
  filePath: string,
  expectedRootStat: Stats | null,
  expectedStats: Stats,
  bytes: Buffer,
  syncDirectory: (directoryPath: string) => Promise<void>,
): Promise<void> {
  const currentHome = await lstat(homeDir);
  if (
    !currentHome.isDirectory() ||
    (expectedRootStat !== null && !sameInode(currentHome, expectedRootStat))
  ) {
    throw new BotHomeUnavailableError('not_contained');
  }
  const handle = await open(
    filePath,
    constants.O_RDWR |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    const fdStats = await handle.stat();
    if (!fdStats.isFile() || fdStats.nlink > 2) {
      throw new BotHomeUnavailableError('not_contained');
    }
    if (!sameInode(fdStats, expectedStats)) {
      throw new BotInstructionsConflictError();
    }
    let written = 0;
    while (written < bytes.length) {
      const result = await handle.write(
        bytes,
        written,
        bytes.length - written,
        written,
      );
      written += result.bytesWritten;
    }
    await handle.truncate(bytes.length);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(dirname(filePath));
}

async function assertValidInstructionEntries(
  home: string,
  agents: Stats | null,
  claude: Stats | null,
): Promise<void> {
  const pair: readonly [InstructionFileName, Stats | null][] = [
    ['AGENTS.md', agents],
    ['CLAUDE.md', claude],
  ];
  for (const [name, stats] of pair) {
    if (stats === null) continue;
    if (!stats.isFile() && !stats.isSymbolicLink()) {
      throw new BotHomeUnavailableError('not_contained');
    }
    if (stats.isSymbolicLink()) {
      const other: InstructionFileName =
        name === 'AGENTS.md' ? 'CLAUDE.md' : 'AGENTS.md';
      const target = await readlink(join(home, name));
      if (target !== other && target !== `./${other}`) {
        throw new BotHomeUnavailableError('not_contained');
      }
    }
  }
  if (agents?.isSymbolicLink() && claude?.isSymbolicLink()) {
    throw new BotHomeUnavailableError('not_contained');
  }
  const isHardLinkPair = Boolean(
    agents?.isFile() && claude?.isFile() && sameInode(agents, claude),
  );
  const hardLinkLimit = isHardLinkPair ? 2 : 1;
  if (
    (agents?.isFile() && agents.nlink > hardLinkLimit) ||
    (claude?.isFile() && claude.nlink > hardLinkLimit)
  ) {
    throw new BotHomeUnavailableError('not_contained');
  }
}

async function observeInstructionPair(
  home: string,
  botId: BotId,
): Promise<ObservedInstructionPair> {
  let rootStat: Stats | null = null;
  try {
    const info = await lstat(home);
    if (!info.isDirectory()) throw new BotHomeUnavailableError('not_contained');
    rootStat = info;
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }

  const entries: Record<
    InstructionFileName,
    ObservedInstructionEntry | undefined
  > = {
    'AGENTS.md': undefined,
    'CLAUDE.md': undefined,
  };

  for (const name of INSTRUCTION_NAMES) {
    const filePath = join(home, name);
    const stats = await optionalLstat(filePath);
    if (stats === null) continue;
    if (!stats.isFile() && !stats.isSymbolicLink())
      throw new BotHomeUnavailableError('not_contained');
    if (stats.isSymbolicLink()) {
      const other: InstructionFileName =
        name === 'AGENTS.md' ? 'CLAUDE.md' : 'AGENTS.md';
      const target = await readlink(filePath);
      if (target !== other && target !== `./${other}`)
        throw new BotHomeUnavailableError('not_contained');
      entries[name] = { stats, link: target };
    } else {
      const handle = await open(
        filePath,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
      try {
        const fdStats = await handle.stat();
        if (!fdStats.isFile() || !sameInode(fdStats, stats)) {
          throw new BotHomeUnavailableError('not_contained');
        }
        const bytes = await handle.readFile();
        entries[name] = { stats: fdStats, bytes };
      } finally {
        await handle.close();
      }
    }
  }

  const agents = entries['AGENTS.md'];
  const claude = entries['CLAUDE.md'];
  const isHardLinkPair = Boolean(
    agents !== undefined &&
    agents.link === undefined &&
    claude !== undefined &&
    claude.link === undefined &&
    sameInode(agents.stats, claude.stats),
  );
  const hardLinkLimit = isHardLinkPair ? 2 : 1;
  if (
    (agents?.stats.isFile() && agents.stats.nlink > hardLinkLimit) ||
    (claude?.stats.isFile() && claude.stats.nlink > hardLinkLimit)
  ) {
    throw new BotHomeUnavailableError('not_contained');
  }
  if (agents?.link !== undefined && claude?.link !== undefined)
    throw new BotHomeUnavailableError('not_contained');

  const bothRegular =
    agents !== undefined &&
    agents.link === undefined &&
    claude !== undefined &&
    claude.link === undefined;
  const divergent =
    bothRegular &&
    !isHardLinkPair &&
    agents.bytes !== undefined &&
    claude.bytes !== undefined &&
    !agents.bytes.equals(claude.bytes);
  const isCopyMirror = bothRegular && !isHardLinkPair && !divergent;

  // Match `chat-project-instructions.ts`: a mirrored regular-file pair writes
  // `CLAUDE.md` first and mirrors `AGENTS.md` with a v2 pending-save receipt;
  // a divergent pair displays `CLAUDE.md` and refuses saves until reconciled.
  const primaryName: InstructionFileName =
    isCopyMirror || divergent
      ? 'CLAUDE.md'
      : agents !== undefined && agents.link === undefined
        ? 'AGENTS.md'
        : claude !== undefined && claude.link === undefined
          ? 'CLAUDE.md'
          : 'AGENTS.md';
  const counterpartName: InstructionFileName =
    primaryName === 'AGENTS.md' ? 'CLAUDE.md' : 'AGENTS.md';
  const primary = entries[primaryName];

  // Hash the portable botId rather than the host-specific absolute `home` path
  // so daemon (canonicalDataRoot) and main (getDataDir()) compute matching
  // revisions even when dataRoot traverses a symlink.
  const hash = createHash('sha256').update(
    JSON.stringify([botId, primaryName]),
  );
  for (const name of INSTRUCTION_NAMES) {
    const entry = entries[name];
    hash.update(
      JSON.stringify([
        name,
        entry ? statIdentity(entry.stats) : null,
        entry?.link ?? null,
      ]),
    );
    if (entry?.bytes) hash.update(entry.bytes);
  }

  return {
    rootStat,
    entries,
    primaryName,
    counterpartName,
    isHardLinkPair,
    isCopyMirror,
    divergent,
    primaryBytes: primary?.bytes,
    content: primary?.bytes?.toString('utf8') ?? '',
    revision: hash.digest('hex'),
  };
}

async function recoverManagedCopySave(
  home: string,
  botId: BotId,
  observed: ObservedInstructionPair,
  pendingPath: string,
  syncDirectory: (directoryPath: string) => Promise<void>,
): Promise<ObservedInstructionPair> {
  if (!observed.divergent) {
    await unlink(pendingPath).catch(() => undefined);
    return observed;
  }
  const primary = observed.entries['CLAUDE.md'];
  const mirror = observed.entries['AGENTS.md'];
  const after = primary?.bytes;
  const before = mirror?.bytes;
  if (
    observed.rootStat === null ||
    primary === undefined ||
    mirror === undefined ||
    after === undefined ||
    before === undefined ||
    before.equals(after)
  ) {
    return observed;
  }
  const expected = copySaveReceipt(
    observed.rootStat,
    primary.stats,
    mirror.stats,
    before,
    after,
  );
  if (!(await hasCopySaveReceipt(pendingPath, expected))) {
    return observed;
  }
  await writeBotFileAtomically(join(home, 'AGENTS.md'), after, {
    mode: 0o600,
    durable: true,
    syncDirectory,
  });
  await unlink(pendingPath).catch(() => undefined);
  return observeInstructionPair(home, botId);
}

export function createBotHomeService(
  dependencies: BotHomeServiceDependencies,
): BotHomeService {
  const platform = dependencies.platform ?? 'linux';
  const syncDirectory = dependencies.syncDirectory ?? syncBotDirectory;
  const appWorkspacesRoot = join(dependencies.dataRoot, 'app-workspaces');
  const queues = new Map<BotId, ReturnType<typeof createSerialQueue>>();

  const customBotFolder = (botId: BotId): string =>
    join(appWorkspacesRoot, projectIdForCustomBotId(botId));
  const customBotHomeDir = (botId: BotId): string =>
    join(customBotFolder(botId), 'home');
  const customBotSettingsFilePath = (botId: BotId): string =>
    join(customBotFolder(botId), 'settings.json');
  const customBotInstructionSavePath = (botId: BotId): string =>
    join(customBotFolder(botId), 'instruction-save.json');
  // Not the Orchestrator's `settings.json`: `core.appAdvisor.settings` owns
  // that file (description, retention).
  const defaultBotSettingsFilePath = (): string =>
    join(appWorkspacesRoot, APP_ADVISOR_PROJECT_ID, 'bot-settings.json');
  const assertDefaultBotSettingsAvailable = (): void => {
    if (!dependencies.isEnabled())
      throw new BotHomeUnavailableError('experiment_off');
  };

  const customHomeQueue = (
    botId: BotId,
  ): ReturnType<typeof createSerialQueue> => {
    let queue = queues.get(botId);
    if (!queue) {
      queue = createSerialQueue();
      queues.set(botId, queue);
    }
    return queue;
  };

  async function assertCustomBotActive(
    botId: BotId,
    allowArchived = false,
    allowDeleted = false,
    checkLabsGate = true,
  ): Promise<BotRecord> {
    if (checkLabsGate && !dependencies.isEnabled())
      throw new BotHomeUnavailableError('experiment_off');
    await dependencies.store.loadForRead();
    const record = dependencies.store
      .snapshot()
      .find((entry) => entry.botId === botId);
    if (
      record?.kind !== 'custom' ||
      (record.deletedAt !== null && !allowDeleted)
    )
      throw new BotHomeUnavailableError('unknown_bot');
    if (record.archive !== undefined && !allowArchived)
      throw new BotHomeUnavailableError('archived');
    return record;
  }

  async function assertCustomBotFolderLinkFree(botId: BotId): Promise<void> {
    const home = customBotHomeDir(botId);
    for (const dirPath of [dirname(home), home]) {
      const entry = await optionalLstat(dirPath);
      if (entry === null) return;
      if (entry.isSymbolicLink() || !entry.isDirectory())
        throw new BotHomeUnavailableError('not_contained');
    }
  }

  async function assertCustomBotHomeAvailable(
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

  async function assertCustomBotHomeAvailableForShareRecord(
    botId: BotId,
    options?: BotShareRecordOptions,
  ): Promise<BotRecord> {
    const record = await assertCustomBotActive(
      botId,
      options?.allowArchived === true,
      options?.allowDeleted === true,
      false,
    );
    await assertCustomBotFolderLinkFree(botId);
    return record;
  }

  async function scaffoldCustomBotHome(botId: BotId): Promise<{
    home: string;
    defaultInstructions: string;
  }> {
    const record = await assertCustomBotHomeAvailable(botId);
    const defaultInstructions = renderBotDefaultInstructions(record);
    const home = customBotHomeDir(botId);
    await mkdir(home, { recursive: true });
    await assertCustomBotFolderLinkFree(botId);

    const [agents, claude] = await Promise.all([
      optionalLstat(join(home, 'AGENTS.md')),
      optionalLstat(join(home, 'CLAUDE.md')),
    ]);
    await assertValidInstructionEntries(home, agents, claude);

    if (agents === null && claude === null) {
      try {
        await writeFile(join(home, 'AGENTS.md'), defaultInstructions, {
          encoding: 'utf8',
          flag: 'wx',
        });
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
      }
      try {
        await symlink('AGENTS.md', join(home, 'CLAUDE.md'), 'file');
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') {
          if (!isLinkPermissionFallback(error)) throw error;
          try {
            await writeFile(join(home, 'CLAUDE.md'), defaultInstructions, {
              encoding: 'utf8',
              flag: 'wx',
            });
          } catch (copyError) {
            if (errorCode(copyError) !== 'EEXIST') throw copyError;
          }
        }
      }
    } else if (agents !== null && claude === null && agents.isFile()) {
      try {
        await symlink('AGENTS.md', join(home, 'CLAUDE.md'), 'file');
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') {
          if (!isLinkPermissionFallback(error)) throw error;
          const observed = await observeInstructionPair(home, botId);
          try {
            await writeFile(join(home, 'CLAUDE.md'), observed.content, {
              encoding: 'utf8',
              flag: 'wx',
            });
          } catch (copyError) {
            if (errorCode(copyError) !== 'EEXIST') throw copyError;
          }
        }
      }
    } else if (claude !== null && agents === null && claude.isFile()) {
      try {
        await symlink('CLAUDE.md', join(home, 'AGENTS.md'), 'file');
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') {
          if (!isLinkPermissionFallback(error)) throw error;
          const observed = await observeInstructionPair(home, botId);
          try {
            await writeFile(join(home, 'AGENTS.md'), observed.content, {
              encoding: 'utf8',
              flag: 'wx',
            });
          } catch (copyError) {
            if (errorCode(copyError) !== 'EEXIST') throw copyError;
          }
        }
      }
    }

    return { home, defaultInstructions };
  }

  async function withBotInstructionsLock<T>(
    botId: BotId,
    operation: () => Promise<T>,
  ): Promise<T> {
    await assertCustomBotHomeAvailable(botId);
    return withBotFileLock(customBotInstructionSavePath(botId), async () => {
      await assertCustomBotHomeAvailable(botId);
      return operation();
    });
  }

  async function ensureCustomBotTurnHome(botId: BotId): Promise<string> {
    return customHomeQueue(botId)(() =>
      withBotInstructionsLock(
        botId,
        async () => (await scaffoldCustomBotHome(botId)).home,
      ),
    );
  }

  async function scaffoldNewCustomBotHome(botId: BotId): Promise<void> {
    if (botId === APP_ADVISOR_BOT_ID) return;
    try {
      await ensureCustomBotTurnHome(botId);
    } catch (error) {
      try {
        dependencies.log?.(
          `[bots] The new Bot's home could not be prepared yet: ${error instanceof Error ? error.name : 'unknown error'}.`,
          error,
        );
      } catch {
        // Logging failure must not fail creation.
      }
    }
  }

  async function readCustomBotInstructions(
    botId: BotId,
  ): Promise<BotInstructionsRead> {
    return customHomeQueue(botId)(() =>
      withBotInstructionsLock(botId, async () => {
        const { home } = await scaffoldCustomBotHome(botId);
        const initial = await observeInstructionPair(home, botId);
        const observed = await recoverManagedCopySave(
          home,
          botId,
          initial,
          customBotInstructionSavePath(botId),
          syncDirectory,
        );
        return { content: observed.content, revision: observed.revision };
      }),
    );
  }

  async function saveCustomBotInstructions(
    botId: BotId,
    request: BotInstructionsSaveInput,
  ): Promise<string> {
    const revision = await customHomeQueue(botId)(() =>
      withBotInstructionsLock(botId, async () => {
        const { home } = await scaffoldCustomBotHome(botId);
        const pendingPath = customBotInstructionSavePath(botId);
        const observed = await recoverManagedCopySave(
          home,
          botId,
          await observeInstructionPair(home, botId),
          pendingPath,
          syncDirectory,
        );
        if (observed.revision !== request.revision)
          throw new BotInstructionsConflictError();
        if (observed.divergent)
          throw new UnsupportedInstructionLayoutError(
            'AGENTS.md and CLAUDE.md contain different instructions. Reconcile them before editing.',
          );
        const afterBytes = Buffer.from(request.content, 'utf8');
        if (
          observed.primaryBytes !== undefined &&
          observed.primaryBytes.equals(afterBytes)
        ) {
          return observed.revision;
        }
        if (observed.isHardLinkPair) {
          const primaryEntry = observed.entries[observed.primaryName];
          if (primaryEntry === undefined) {
            throw new BotHomeUnavailableError('not_contained');
          }
          await writeInPlaceDurably(
            home,
            join(home, observed.primaryName),
            observed.rootStat,
            primaryEntry.stats,
            afterBytes,
            syncDirectory,
          );
        } else if (observed.isCopyMirror) {
          const claudePath = join(home, 'CLAUDE.md');
          const agentsPath = join(home, 'AGENTS.md');
          const beforeBytes = observed.primaryBytes ?? Buffer.alloc(0);
          const mirrorEntry = observed.entries['AGENTS.md'];
          await writeBotFileAtomically(claudePath, afterBytes, {
            mode: 0o600,
            durable: true,
            syncDirectory,
          });
          if (observed.rootStat !== null && mirrorEntry !== undefined) {
            try {
              const newPrimaryStats = await lstat(claudePath);
              await writeBotFileAtomically(
                pendingPath,
                copySaveReceipt(
                  observed.rootStat,
                  newPrimaryStats,
                  mirrorEntry.stats,
                  beforeBytes,
                  afterBytes,
                ),
                {
                  mode: 0o600,
                  durable: true,
                  syncDirectory,
                },
              );
            } catch (receiptError) {
              await writeBotFileAtomically(claudePath, beforeBytes, {
                mode: 0o600,
                durable: true,
                syncDirectory,
              }).catch(() => undefined);
              throw receiptError;
            }
          }
          if (dependencies.beforeMirrorWrite) {
            await dependencies.beforeMirrorWrite();
          }
          await writeBotFileAtomically(agentsPath, afterBytes, {
            mode: 0o600,
            durable: true,
            syncDirectory,
          });
          await unlink(pendingPath).catch(() => undefined);
        } else {
          const primaryPath = join(home, observed.primaryName);
          await writeBotFileAtomically(primaryPath, afterBytes, {
            mode: 0o600,
            durable: true,
            syncDirectory,
          });
        }
        const after = await observeInstructionPair(home, botId);
        return after.revision;
      }),
    );
    if (dependencies.onInstructionsSaved) {
      try {
        await dependencies.onInstructionsSaved(botId);
      } catch (error) {
        dependencies.log?.(
          '[bots] Post-instruction-save notification failed',
          error,
        );
      }
    }
    return revision;
  }

  async function flushCustomBotInstructionsDurably(
    botId: BotId,
  ): Promise<void> {
    await customHomeQueue(botId)(() =>
      withBotInstructionsLock(botId, async () => {
        const home = customBotHomeDir(botId);
        for (const name of INSTRUCTION_NAMES) {
          const filePath = join(home, name);
          const info = await optionalLstat(filePath);
          if (info?.isFile() !== true) continue;
          const openFlags =
            (platform === 'win32' ? constants.O_RDWR : constants.O_RDONLY) |
            (constants.O_NOFOLLOW ?? 0) |
            (constants.O_NONBLOCK ?? 0);
          const file = await open(filePath, openFlags);
          try {
            const fdStats = await file.stat();
            if (!fdStats.isFile() || !sameInode(fdStats, info)) {
              throw new BotHomeUnavailableError('not_contained');
            }
            await file.sync();
          } finally {
            await file.close();
          }
        }
        await syncDirectory(home);
        await syncDirectory(customBotFolder(botId));
      }),
    );
  }

  async function guardCustomBotProjectEntry(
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

  async function guardCustomBotStorage(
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

  async function guardCustomBotArchiveCapture(
    projectId: string,
    paths: readonly string[],
  ): Promise<void> {
    const botId = botIdForProjectId(projectId);
    if (botId === null || botId === APP_ADVISOR_BOT_ID) return;
    await assertCustomBotActive(botId, true);
    await assertCustomBotFolderLinkFree(botId);
    const folder = customBotFolder(botId);
    for (const targetPath of paths) {
      const absolutePath = resolve(targetPath);
      const named = customBotFolderProjectOf(appWorkspacesRoot, absolutePath);
      if (named !== null) {
        if (named !== projectId)
          throw new BotHomeUnavailableError('not_contained');
        await assertBotFolderPathContained(folder, absolutePath);
        continue;
      }
      const reached = customBotFolderProjectOf(
        await realLocationOf(appWorkspacesRoot),
        await realLocationOf(absolutePath),
      );
      if (reached !== null) throw new BotHomeUnavailableError('not_contained');
    }
  }

  async function guardBotOwnedPath(
    targetPath: string,
    ownerProjectId?: string,
  ): Promise<string> {
    const absolutePath = resolve(targetPath);
    const named = customBotFolderProjectOf(appWorkspacesRoot, absolutePath);
    if (named !== null) {
      if (ownerProjectId !== undefined && named !== ownerProjectId)
        throw new BotHomeUnavailableError('not_contained');
      await guardCustomBotProjectEntry(named, [absolutePath]);
      return absolutePath;
    }
    const reached = customBotFolderProjectOf(
      await realLocationOf(appWorkspacesRoot),
      await realLocationOf(absolutePath),
    );
    if (reached === null) return targetPath;
    await guardCustomBotProjectEntry(reached);
    throw new BotHomeUnavailableError('not_contained');
  }

  async function customBotLifecycleProbe(): Promise<
    (botId: BotId) => 'unknown_bot' | 'archived' | null
  > {
    await dependencies.store.loadForRead();
    return (botId) => {
      const record = dependencies.store
        .snapshot()
        .find((entry) => entry.botId === botId);
      if (record?.kind !== 'custom' || record.deletedAt !== null)
        return 'unknown_bot';
      return record.archive === undefined ? null : 'archived';
    };
  }

  return {
    dataRoot: dependencies.dataRoot,
    customBotFolder,
    customBotHomeDir,
    customBotSettingsFilePath,
    defaultBotSettingsFilePath,
    assertDefaultBotSettingsAvailable,
    customHomeQueue,
    assertCustomBotHomeAvailable,
    assertCustomBotHomeAvailableForShareRecord,
    customBotLifecycleProbe,
    ensureCustomBotTurnHome,
    scaffoldNewCustomBotHome,
    readCustomBotInstructions,
    saveCustomBotInstructions,
    flushCustomBotInstructionsDurably,
    guardCustomBotProjectEntry,
    guardCustomBotStorage,
    guardCustomBotArchiveCapture,
    guardBotOwnedPath,
  };
}

interface BotOperationErrorMapping {
  readonly kind:
    | 'not_found'
    | 'conflict'
    | 'already_exists'
    | 'invalid_argument'
    | 'failed_precondition'
    | 'capability_unavailable'
    | 'unavailable';
  readonly code?:
    | 'core.bots.notFound'
    | 'core.bots.revisionConflict'
    | 'core.bots.nameConflict'
    | 'core.bots.invalidInput'
    | 'core.bots.unknownProject'
    | 'core.bots.defaultBotProtected'
    | 'core.bots.unavailable'
    | 'core.bots.storageFailed'
    | 'core.bots.archiveInProgress';
  readonly message: string;
  readonly retry: { readonly kind: 'never' };
}

const BOT_OPERATION_ERRORS: Record<
  Exclude<BotRegistryFailure, 'key_reused'>,
  BotOperationErrorMapping
> = {
  unknown_bot: {
    kind: 'not_found',
    code: 'core.bots.notFound',
    message: 'This Bot is not available.',
    retry: { kind: 'never' },
  },
  revision_conflict: {
    kind: 'conflict',
    code: 'core.bots.revisionConflict',
    message: 'This Bot changed before your request completed.',
    retry: { kind: 'never' },
  },
  name_conflict: {
    kind: 'already_exists',
    code: 'core.bots.nameConflict',
    message: 'A Bot with that name already exists.',
    retry: { kind: 'never' },
  },
  invalid_input: {
    kind: 'invalid_argument',
    code: 'core.bots.invalidInput',
    message: 'Check the Bot details and try again.',
    retry: { kind: 'never' },
  },
  unknown_project: {
    kind: 'not_found',
    code: 'core.bots.unknownProject',
    message: 'The selected project is not available.',
    retry: { kind: 'never' },
  },
  default_bot_protected: {
    kind: 'failed_precondition',
    code: 'core.bots.defaultBotProtected',
    message: 'This change is not available for the default Bot.',
    retry: { kind: 'never' },
  },
  experiment_off: {
    kind: 'capability_unavailable',
    code: 'core.bots.unavailable',
    message: 'Bots are unavailable while the experiment is off.',
    retry: { kind: 'never' },
  },
  storage_failed: {
    kind: 'unavailable',
    code: 'core.bots.storageFailed',
    message: 'The Bots registry could not be read or updated.',
    retry: { kind: 'never' },
  },
  archive_in_progress: {
    kind: 'conflict',
    code: 'core.bots.archiveInProgress',
    message: 'This Bot is being archived. Try again when it finishes.',
    retry: { kind: 'never' },
  },
};

function botErrorReason(
  error: unknown,
): Exclude<BotRegistryFailure, 'key_reused'> {
  if (
    error instanceof BotRegistryError &&
    error.reason !== 'key_reused' &&
    Object.prototype.hasOwnProperty.call(BOT_OPERATION_ERRORS, error.reason)
  ) {
    return error.reason;
  }
  return 'storage_failed';
}

export function toCoreBotOperationError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof BotInstructionsConflictError) {
    return new CanopyOperationError(
      {
        kind: 'conflict',
        code: 'core.bots.revisionConflict',
        message: error.message,
        details: { reason: 'revision_conflict' },
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (error instanceof UnsupportedInstructionLayoutError) {
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.bots.unsupportedInstructionLayout',
        message: error.message,
        details: { reason: 'unsupported_instruction_layout' },
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (error instanceof BotDefinitionVersionError) {
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.bots.unsupportedDefinitionVersion',
        message: error.message,
        details: { reason: 'unsupported_definition_version' },
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (error instanceof BotHomeUnavailableError) {
    if (error.reason === 'experiment_off') {
      return toCoreBotOperationError(new BotRegistryError('experiment_off'));
    }
    if (error.reason === 'unknown_bot') {
      return toCoreBotOperationError(new BotRegistryError('unknown_bot'));
    }
    return new CanopyOperationError(
      {
        kind: 'failed_precondition',
        code: 'core.bots.storageFailed',
        message: error.message,
        details: { reason: 'storage_failed' },
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (error instanceof BotRegistryError && error.reason === 'key_reused') {
    return new CanopyOperationError({
      kind: 'conflict',
      message: 'This idempotency key was used with other parameters.',
      retry: { kind: 'never' },
    });
  }
  const reason = botErrorReason(error);
  const mapping = BOT_OPERATION_ERRORS[reason];
  const outcomeUnknown =
    error instanceof BotRegistryError && error.outcomeUnknown;
  return new CanopyOperationError({
    kind: mapping.kind,
    ...(mapping.code === undefined ? {} : { code: mapping.code }),
    message: mapping.message,
    details: { reason },
    retry: outcomeUnknown ? { kind: 'same_idempotency_key' } : mapping.retry,
  });
}

/** The only definition version this build reads and writes. */
export const BOT_DEFINITION_VERSION = 1;

export type BotSharedSource =
  | {
      readonly kind: 'public';
      readonly externalId: string;
      /** CAN-9780: the link it was read through; absent on older copies. */
      readonly linkId?: string;
    }
  | { readonly kind: 'shared'; readonly sharedBotId: string };

export interface BotCopyBaseline {
  /** The shared name (S7b); absent on a copy added before it. */
  readonly name?: string;
  readonly routines: Readonly<Record<string, string>>;
  readonly plugins: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
  }>;
}

export interface BotPendingUpdate {
  readonly contentHash: string;
  /** Every part an unfinished Update may have written (rule B). */
  readonly touched: {
    readonly identity: boolean;
    readonly instructions: boolean;
    readonly routines: readonly string[];
    /** Every creator's name an unfinished Update may have given the copy. */
    readonly names: readonly string[];
    /** Routine ids any unfinished Update may have deleted (rule B). */
    readonly removed: readonly string[];
    /**
     * CAN-9550: hashes of every workflow text, and of every workflow
     * routine as Review projects it, one may have written.
     */
    readonly workflowHashes: readonly string[];
  };
}

export interface BotInstalledFrom {
  readonly source: BotSharedSource;
  readonly installedContentHash: string;
  readonly installedName: string;
  readonly partHashes: {
    readonly identity: string;
    readonly instructions: string;
    readonly plugins: string;
    readonly routines: Readonly<Record<string, string>>;
  };
  readonly installedAt: string;
  readonly dismissedContentHash: string | null;
  readonly copyBaseline?: BotCopyBaseline;
  /** CAN-9529 S7b: an Update that started and hasn't finished (rule U3). */
  readonly pendingUpdate?: BotPendingUpdate;
}

export type BotShareAudience = 'team' | 'organization' | 'public';

export interface BotSharePendingInclude {
  readonly plugins: boolean;
  readonly routines: boolean;
  readonly contentHash: string;
}

export interface BotSharePendingCreate {
  readonly key: string;
  readonly body: CreateSharedBotBody;
}

/**
 * CAN-9794 rule S: a Stop this desktop saved before sending its delete,
 * under the account that sent it.
 */
export interface BotSharePendingStop {
  readonly accountId: string;
}

export interface BotShareRecord {
  readonly sharedBotId: string;
  readonly audience: BotShareAudience;
  readonly publishedContentHash: string;
  readonly externalId: string | null;
  readonly publishedAt: string;
  readonly includePlugins: boolean;
  readonly includeRoutines: boolean;
  readonly accountId: string | null;
  readonly pendingAudience: BotShareAudience | null;
  readonly pendingInclude: BotSharePendingInclude | null;
  readonly pendingCreate: BotSharePendingCreate | null;
  readonly pendingStop?: BotSharePendingStop;
}

export interface BotSettingsFile {
  readonly version: 1;
  readonly archiveRetentionDays: number | null;
  readonly autoArchiveDays: number | null;
  readonly definition: {
    readonly definitionVersion: typeof BOT_DEFINITION_VERSION;
    readonly pluginSelections: ChatTabPluginSelections;
  };
  readonly share: BotShareRecord | null;
  readonly installedFrom: BotInstalledFrom | null;
  /**
   * CAN-10100: how many tasks the Bot runs at once, always 1-3 in memory.
   * Written to the file only when it is not 1.
   */
  readonly workAtOnce: BotWorkAtOnce;
  /**
   * CAN-10151: the Bot's own mode, or `null` to use the default. A stored
   * value that is not a mode reads as `null`. Written only when set.
   */
  readonly botMode: BotMode | null;
  /**
   * CAN-10174: whether the Bot's chats resume on their own after a usage
   * limit clears. Only `false` is stored; any other value reads as on.
   */
  readonly resumeAfterUsageLimits: boolean;
  /**
   * CAN-10161: when the one-time "switch to Autopilot?" card was first shown
   * in this Bot's chat, or `null` if never. Write-once: the first time stays.
   * A stored value that isn't an ISO time reads as `null`. Written only when
   * set.
   */
  readonly botModeIntroSeenAt: string | null;
  /**
   * CAN-10216: what starts the Bot from Linear, GitHub, a webhook or Gmail
   * (CAN-10501), read through `parseBotTriggerSettings`. Written only when a source is set up;
   * a write without a triggers change keeps the stored value as it was.
   */
  readonly triggers: BotTriggerSettings;
  /**
   * CAN-10495: whether the Bot answers Telegram messages that name it. Only
   * `true` is stored; any other value reads as off.
   */
  readonly answersTelegram: boolean;
  /**
   * CAN-10491: the template the Bot was created from, read through
   * `parseBotTemplateProvenance`, or `null`. Write-once: once the file holds
   * any value (a newer app's or an unreadable one included), every write
   * keeps it as stored.
   */
  readonly createdFromTemplate: BotTemplateProvenance | null;
  /**
   * Whether the Bot checks in on its own when a work item is due, and when
   * the person chose Not now on the chat's offer. Off until the person turns
   * it on. Written only when on or dismissed.
   */
  readonly checkIns: BotCheckInsSetting;
  /**
   * When the Bot may check in or offer a suggestion; `null` is any time. A
   * missing or unreadable value reads as weekdays, 9:00 AM to 6:00 PM.
   * Written only when it differs from that default.
   */
  readonly activeHours: BotActiveHours | null;
  /**
   * How many unprompted suggestions a check-in may offer per rolling 24
   * hours: 0, 1 or 3. Anything else reads as 1. Written only when not 1.
   */
  readonly suggestionsPerDay: BotSuggestionsPerDay;
}

export type BotShareCleanupRead =
  | { readonly status: 'read'; readonly share: BotShareRecord | null }
  | { readonly status: 'malformed_share' }
  | { readonly status: 'unreadable' };

export type BotSettingsPatch = Partial<
  Pick<
    BotSettingsFile,
    | 'archiveRetentionDays'
    | 'autoArchiveDays'
    | 'share'
    | 'installedFrom'
    | 'workAtOnce'
    | 'botMode'
    | 'resumeAfterUsageLimits'
    | 'answersTelegram'
    | 'activeHours'
    | 'suggestionsPerDay'
  > & {
    /**
     * A change to check-ins, applied inside the write: turn them on or off,
     * or record Not now on the chat's offer (stamped with the writer's
     * clock; the first time stays).
     */
    readonly checkInsChange: {
      readonly enabled?: boolean;
      readonly dismissOffer?: true;
    };
    /** CAN-10161: records the card as shown unless it already was. */
    readonly botModeIntroSeenAt: string;
    /**
     * CAN-10216: one change to the Bot's triggers, applied to the stored
     * value inside the settings write.
     */
    readonly triggersChange: BotTriggerChange;
    /** CAN-10491: recorded only when the file holds no provenance yet. */
    readonly createdFromTemplate: BotTemplateProvenance;
    readonly pluginSelections: ChatTabPluginSelections;
    /**
     * CAN-9774: skills and plugins added to the current selections, inside
     * the settings write, so the person's own picks and collections stay.
     */
    readonly addedPluginSelections: Pick<
      ChatTabPluginSelections,
      'skillRefs' | 'pluginRefs'
    >;
  }
>;

/** `current` plus `added`, each skill and plugin once. */
function withAddedSelections(
  current: ChatTabPluginSelections,
  added: Pick<ChatTabPluginSelections, 'skillRefs' | 'pluginRefs'>,
): ChatTabPluginSelections {
  const skillKey = (ref: { sourceId: string; skillName: string }): string =>
    JSON.stringify([ref.sourceId, ref.skillName]);
  const pluginKey = (ref: {
    marketplaceId: string;
    pluginName: string;
  }): string => JSON.stringify([ref.marketplaceId, ref.pluginName]);
  const skills = new Set(current.skillRefs.map(skillKey));
  const plugins = new Set(current.pluginRefs.map(pluginKey));
  return {
    ...current,
    skillRefs: [
      ...current.skillRefs,
      ...added.skillRefs.filter((ref) => !skills.has(skillKey(ref))),
    ],
    pluginRefs: [
      ...current.pluginRefs,
      ...added.pluginRefs.filter((ref) => !plugins.has(pluginKey(ref))),
    ],
  };
}

export interface BotSettingsWriteOptions extends BotHomeAvailabilityOptions {
  readonly durable?: boolean;
}

export class BotDefinitionVersionError extends Error {
  readonly reason = 'unsupported_definition_version';

  constructor(readonly definitionVersion: unknown) {
    super(
      'This Bot was set up by a newer version of the app. Update the app to use it.',
    );
    this.name = 'BotDefinitionVersionError';
  }
}

export class BotSettingsUnreadableError extends Error {
  readonly reason = 'settings_unreadable';

  constructor() {
    super(
      'Couldn’t read this Bot’s settings file, so nothing was saved. Try again.',
    );
    this.name = 'BotSettingsUnreadableError';
  }
}

const SHARE_AUDIENCES: readonly BotShareAudience[] = [
  'team',
  'organization',
  'public',
];

const VALID_AUTH_HANDLERS: ReadonlySet<string> = new Set([
  'canopy',
  'provider',
  'account',
]);

const sha1 = (data: Uint8Array): Uint8Array =>
  createHash('sha1').update(data).digest();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

function isSafeReferenceSegment(value: string): boolean {
  return (
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\0')
  );
}

function normalizeSkillSourceId(
  sourceId: string,
  brandInternalName?: string,
): string | undefined {
  if (!sourceId) return undefined;
  if (
    sourceId === 'builtin' ||
    sourceId === 'builtin:app' ||
    sourceId === 'builtin/app' ||
    (brandInternalName !== undefined &&
      (sourceId === `builtin:${brandInternalName}` ||
        sourceId === `builtin/${brandInternalName}`))
  ) {
    return 'builtin:app';
  }
  return isSafeReferenceSegment(sourceId) ? sourceId : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function arrayOfStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    result.push(trimmed);
  }
  return result;
}

function normalizeAuthPreferences(value: unknown): McpHttpAuthPreference[] {
  if (!Array.isArray(value)) return [];
  const result: McpHttpAuthPreference[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const { target, handler } = entry;
    if (typeof handler !== 'string' || !VALID_AUTH_HANDLERS.has(handler))
      continue;
    const authHandler: McpHttpAuthHandler =
      handler === 'canopy'
        ? 'canopy'
        : handler === 'provider'
          ? 'provider'
          : 'account';
    if (!isRecord(target)) continue;
    if (
      target.kind === 'standalone' &&
      typeof target.serverId === 'string' &&
      typeof target.configId === 'string'
    ) {
      result.push({
        target: {
          kind: 'standalone',
          serverId: target.serverId,
          configId: target.configId,
        },
        handler: authHandler,
      });
    } else if (
      target.kind === 'plugin' &&
      typeof target.marketplaceId === 'string' &&
      typeof target.pluginName === 'string' &&
      typeof target.serverName === 'string'
    ) {
      result.push({
        target: {
          kind: 'plugin',
          marketplaceId: target.marketplaceId,
          pluginName: target.pluginName,
          serverName: target.serverName,
        },
        handler: authHandler,
      });
    }
  }
  return result;
}

/** Electron-free normalization matching `normalizePluginSelections`. */
export function normalizeBotPluginSelections(
  input: unknown,
  brandInternalName?: string,
): ChatTabPluginSelections {
  const source = isRecord(input) ? input : {};
  const collectionIds = uniqueStrings([
    ...arrayOfStrings(source.collectionIds),
    ...arrayOfStrings(source.bundleIds),
  ]);

  const skillRefs: ChatTabPluginSelections['skillRefs'] = [];
  if (Array.isArray(source.skillRefs)) {
    const seen = new Set<string>();
    for (const entry of source.skillRefs) {
      if (!isRecord(entry)) continue;
      const rawSourceId =
        typeof entry.sourceId === 'string' ? entry.sourceId.trim() : '';
      const sourceId = normalizeSkillSourceId(rawSourceId, brandInternalName);
      const skillName =
        typeof entry.skillName === 'string' ? entry.skillName.trim() : '';
      const owner = readSelectionRefOwner(entry);
      if (
        sourceId === undefined ||
        !skillName ||
        !isSafeReferenceSegment(skillName) ||
        !owner.ok
      )
        continue;
      const key = `${sourceId}\0${skillName}\0${selectionRefOwnerKey(owner.owner)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      skillRefs.push(
        withSelectionRefOwner({ sourceId, skillName }, owner.owner),
      );
    }
  }

  const pluginRefs: ChatTabPluginSelections['pluginRefs'] = [];
  if (Array.isArray(source.pluginRefs)) {
    const seen = new Set<string>();
    for (const entry of source.pluginRefs) {
      if (!isRecord(entry)) continue;
      const marketplaceId =
        typeof entry.marketplaceId === 'string'
          ? entry.marketplaceId.trim()
          : '';
      const pluginName =
        typeof entry.pluginName === 'string' ? entry.pluginName.trim() : '';
      const owner = readSelectionRefOwner(entry);
      if (!marketplaceId || !pluginName || !owner.ok) continue;
      const key = `${marketplaceId}\0${pluginName}\0${selectionRefOwnerKey(owner.owner)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      pluginRefs.push(
        withSelectionRefOwner({ marketplaceId, pluginName }, owner.owner),
      );
    }
  }

  const result: ChatTabPluginSelections = {
    collectionIds,
    skillRefs,
    pluginRefs,
  };

  if (source.mcpServerRefs !== undefined) {
    const mcpServerRefs: NonNullable<ChatTabPluginSelections['mcpServerRefs']> =
      [];
    if (Array.isArray(source.mcpServerRefs)) {
      const seen = new Set<string>();
      for (const entry of source.mcpServerRefs) {
        if (!isRecord(entry)) continue;
        const serverId =
          typeof entry.serverId === 'string' ? entry.serverId.trim() : '';
        const configId =
          typeof entry.configId === 'string' ? entry.configId.trim() : '';
        const owner = readSelectionRefOwner(entry);
        if (
          !serverId ||
          !isSafeReferenceSegment(serverId) ||
          !configId ||
          !owner.ok
        )
          continue;
        const key = `${serverId}\0${configId}\0${selectionRefOwnerKey(owner.owner)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        mcpServerRefs.push(
          withSelectionRefOwner({ serverId, configId }, owner.owner),
        );
      }
    }
    result.mcpServerRefs = mcpServerRefs;
  }

  if (source.mcpHttpAuthPreferences !== undefined) {
    result.mcpHttpAuthPreferences = normalizeAuthPreferences(
      source.mcpHttpAuthPreferences,
    );
  }

  if (
    isTryItCapabilityArray(source.unresolvedCapabilities) &&
    source.unresolvedCapabilities.length > 0
  ) {
    result.unresolvedCapabilities = normalizeTryItCapabilities(
      source.unresolvedCapabilities,
    );
  }

  return result;
}

function normalizeRetention(value: unknown): {
  archiveRetentionDays: number | null;
  autoArchiveDays: number | null;
} {
  if (!isRecord(value) || value.version !== 1)
    return { archiveRetentionDays: null, autoArchiveDays: null };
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
  return { archiveRetentionDays, autoArchiveDays };
}

function normalizePendingInclude(
  value: unknown,
): BotSharePendingInclude | null {
  if (
    !isRecord(value) ||
    typeof value.plugins !== 'boolean' ||
    typeof value.routines !== 'boolean' ||
    !nonEmptyString(value.contentHash)
  )
    return null;
  return {
    plugins: value.plugins,
    routines: value.routines,
    contentHash: value.contentHash,
  };
}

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
    includeRoutines: value.includeRoutines === true,
    accountId,
    pendingAudience,
    pendingInclude: normalizePendingInclude(value.pendingInclude),
    pendingCreate,
    ...(isRecord(value.pendingStop) &&
    nonEmptyString(value.pendingStop.accountId)
      ? { pendingStop: { accountId: value.pendingStop.accountId } }
      : {}),
  };
}

function normalizeSharedBotSource(value: unknown): BotSharedSource | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'public' && nonEmptyString(value.externalId))
    return {
      kind: 'public',
      externalId: value.externalId,
      ...(typeof value.linkId === 'string' && isUuid(value.linkId)
        ? { linkId: value.linkId }
        : {}),
    };
  if (value.kind === 'shared' && nonEmptyString(value.sharedBotId))
    return { kind: 'shared', sharedBotId: value.sharedBotId };
  return null;
}

function normalizeRoutineHashes(
  value: unknown,
): Readonly<Record<string, string>> | null {
  if (!isRecord(value)) return null;
  const hashes: Record<string, string> = {};
  for (const [routineId, hash] of Object.entries(value)) {
    if (!nonEmptyString(hash)) return null;
    hashes[routineId] = hash;
  }
  return hashes;
}

function normalizeCopyBaseline(value: unknown): BotCopyBaseline | null {
  if (!isRecord(value)) return null;
  const routines = normalizeRoutineHashes(value.routines);
  if (routines === null || !Array.isArray(value.plugins)) return null;
  const stored: readonly unknown[] = value.plugins;
  const plugins: Array<{ key: string; label: string }> = [];
  for (const plugin of stored) {
    if (
      !isRecord(plugin) ||
      !nonEmptyString(plugin.key) ||
      !nonEmptyString(plugin.label)
    )
      return null;
    plugins.push({ key: plugin.key, label: plugin.label });
  }
  return {
    ...(nonEmptyString(value.name) ? { name: value.name } : {}),
    routines,
    plugins,
  };
}

function nonEmptyStrings(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const listed: readonly unknown[] = value;
  const strings: string[] = [];
  for (const entry of listed) {
    if (!nonEmptyString(entry)) return null;
    strings.push(entry);
  }
  return strings;
}

function normalizePendingUpdate(value: unknown): BotPendingUpdate | null {
  if (!isRecord(value) || !isRecord(value.touched)) return null;
  const { identity, instructions } = value.touched;
  const routines = nonEmptyStrings(value.touched.routines);
  const names = nonEmptyStrings(value.touched.names);
  const removed =
    value.touched.removed === undefined
      ? routines
      : nonEmptyStrings(value.touched.removed);
  // A record from before workflow routines wrote none.
  const workflowHashes = nonEmptyStrings(value.touched.workflowHashes ?? []);
  if (
    !nonEmptyString(value.contentHash) ||
    typeof identity !== 'boolean' ||
    typeof instructions !== 'boolean' ||
    routines === null ||
    names === null ||
    removed === null ||
    workflowHashes === null
  )
    return null;
  return {
    contentHash: value.contentHash,
    touched: {
      identity,
      instructions,
      routines,
      names,
      removed,
      workflowHashes,
    },
  };
}

function normalizeBotInstalledFrom(value: unknown): BotInstalledFrom | null {
  if (!isRecord(value) || !isRecord(value.partHashes)) return null;
  const source = normalizeSharedBotSource(value.source);
  const parts = value.partHashes;
  const routines = normalizeRoutineHashes(parts.routines);
  if (
    source === null ||
    routines === null ||
    !nonEmptyString(value.installedContentHash) ||
    !nonEmptyString(value.installedName) ||
    !nonEmptyString(value.installedAt) ||
    !nonEmptyString(parts.identity) ||
    !nonEmptyString(parts.instructions) ||
    !nonEmptyString(parts.plugins)
  )
    return null;
  const copyBaseline = normalizeCopyBaseline(value.copyBaseline);
  const pendingUpdate = normalizePendingUpdate(value.pendingUpdate);
  return {
    source,
    installedContentHash: value.installedContentHash,
    installedName: value.installedName,
    partHashes: {
      identity: parts.identity,
      instructions: parts.instructions,
      plugins: parts.plugins,
      routines,
    },
    installedAt: value.installedAt,
    dismissedContentHash: nonEmptyString(value.dismissedContentHash)
      ? value.dismissedContentHash
      : null,
    ...(copyBaseline === null ? {} : { copyBaseline }),
    ...(pendingUpdate === null ? {} : { pendingUpdate }),
  };
}

export function normalizeBotSettings(
  value: unknown,
  brandInternalName?: string,
): BotSettingsFile {
  const retention = normalizeRetention(value);
  const definition: Record<string, unknown> =
    isRecord(value) && isRecord(value.definition) ? value.definition : {};
  if (
    definition.definitionVersion !== undefined &&
    definition.definitionVersion !== BOT_DEFINITION_VERSION
  )
    throw new BotDefinitionVersionError(definition.definitionVersion);
  return {
    version: 1,
    archiveRetentionDays: retention.archiveRetentionDays,
    autoArchiveDays: retention.autoArchiveDays,
    definition: {
      definitionVersion: BOT_DEFINITION_VERSION,
      pluginSelections: normalizeBotPluginSelections(
        definition.pluginSelections,
        brandInternalName,
      ),
    },
    share: normalizeBotShare(isRecord(value) ? value.share : undefined),
    installedFrom: normalizeBotInstalledFrom(
      isRecord(value) ? value.installedFrom : undefined,
    ),
    workAtOnce: normalizeBotWorkAtOnce(
      isRecord(value) ? value.workAtOnce : undefined,
    ),
    botMode: parseBotMode(isRecord(value) ? value.botMode : undefined) ?? null,
    resumeAfterUsageLimits: !(
      isRecord(value) && value.resumeAfterUsageLimits === false
    ),
    botModeIntroSeenAt: parseBotModeIntroSeenAt(
      isRecord(value) ? value.botModeIntroSeenAt : undefined,
    ),
    triggers: parseBotTriggerSettings(
      isRecord(value) ? value.triggers : undefined,
    ),
    answersTelegram: isRecord(value) && value.answersTelegram === true,
    createdFromTemplate: parseBotTemplateProvenance(
      isRecord(value) ? value.createdFromTemplate : undefined,
    ),
    checkIns: parseBotCheckIns(isRecord(value) ? value.checkIns : undefined),
    activeHours: parseBotActiveHours(
      isRecord(value) ? value.activeHours : undefined,
    ),
    suggestionsPerDay: parseBotSuggestionsPerDay(
      isRecord(value) ? value.suggestionsPerDay : undefined,
    ),
  };
}

function parseBotCheckIns(value: unknown): BotCheckInsSetting {
  if (!isRecord(value) || typeof value.enabled !== 'boolean')
    return { enabled: false, offerDismissedAt: null };
  const dismissed = value.offerDismissedAt;
  return {
    enabled: value.enabled,
    offerDismissedAt:
      typeof dismissed === 'string' && !Number.isNaN(Date.parse(dismissed))
        ? new Date(dismissed).toISOString()
        : null,
  };
}

/** A stored `null` is any time; a missing or unreadable value, the default. */
function parseBotActiveHours(value: unknown): BotActiveHours | null {
  if (value === null) return null;
  const parsed = BotActiveHoursSchema.safeParse(value);
  return parsed.success ? parsed.data : defaultBotActiveHours();
}

function parseBotSuggestionsPerDay(value: unknown): BotSuggestionsPerDay {
  return value === 0 || value === 1 || value === 3
    ? value
    : DEFAULT_BOT_SUGGESTIONS_PER_DAY;
}

function isDefaultBotActiveHours(value: BotActiveHours | null): boolean {
  return (
    value !== null &&
    value.start === DEFAULT_BOT_ACTIVE_HOURS.start &&
    value.end === DEFAULT_BOT_ACTIVE_HOURS.end &&
    value.days.length === DEFAULT_BOT_ACTIVE_HOURS.days.length &&
    [...value.days]
      .sort()
      .every((day, index) => day === DEFAULT_BOT_ACTIVE_HOURS.days[index])
  );
}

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

export function botSettingsForWrite(
  raw: string | null,
  patch: BotSettingsPatch,
  brandInternalName?: string,
  /** The writer's clock: Gmail's `since` when this write sets Gmail up. */
  now: Date = new Date(),
): {
  readonly settings: BotSettingsFile;
  readonly text: string;
  /** The stored settings the patch applied to. */
  readonly previous: BotSettingsFile;
} {
  const shareRead: BotShareCleanupRead =
    raw === null
      ? { status: 'read', share: null }
      : parseBotShareForCleanup(raw);
  if (shareRead.status === 'unreadable') throw new BotSettingsUnreadableError();
  const stored: unknown = raw === null ? undefined : JSON.parse(raw);
  const current = normalizeBotSettings(stored, brandInternalName);
  const storedTriggers: unknown = isRecord(stored)
    ? stored.triggers
    : undefined;
  // CAN-10491: write-once. Whatever is stored stays as stored; the patch
  // fills it only when nothing is.
  const storedProvenance: unknown = isRecord(stored)
    ? stored.createdFromTemplate
    : undefined;
  // CAN-10216: triggers a newer app wrote are kept, never overwritten.
  if (
    patch.triggersChange !== undefined &&
    isNewerBotTriggerSettings(storedTriggers)
  )
    throw new BotDefinitionVersionError(undefined);
  // CAN-10493: a template's suggested setup applies only while the Bot's
  // stored template still suggests exactly those events; otherwise nothing
  // is written and the reply is the triggers as stored.
  const triggersChange =
    patch.triggersChange !== undefined &&
    isBotTriggerChangeSuggested(
      current.createdFromTemplate,
      patch.triggersChange,
    )
      ? patch.triggersChange
      : undefined;
  const settings = normalizeBotSettings(
    {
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
        pluginSelections: withAddedSelections(
          patch.pluginSelections ?? current.definition.pluginSelections,
          patch.addedPluginSelections ?? { skillRefs: [], pluginRefs: [] },
        ),
      },
      share: patch.share !== undefined ? patch.share : current.share,
      installedFrom:
        patch.installedFrom !== undefined
          ? patch.installedFrom
          : current.installedFrom,
      workAtOnce: patch.workAtOnce ?? current.workAtOnce,
      // `null` is "use default" and clears it (CAN-10151).
      botMode: patch.botMode !== undefined ? patch.botMode : current.botMode,
      resumeAfterUsageLimits:
        patch.resumeAfterUsageLimits ?? current.resumeAfterUsageLimits,
      answersTelegram: patch.answersTelegram ?? current.answersTelegram,
      // Write-once: the first time the card showed stays (CAN-10161).
      botModeIntroSeenAt:
        current.botModeIntroSeenAt ?? patch.botModeIntroSeenAt ?? null,
      triggers:
        triggersChange === undefined
          ? storedTriggers
          : botTriggerSettingsForStorage(
              applyBotTriggerChange(
                current.triggers,
                triggersChange,
                now.toISOString(),
              ),
            ),
      createdFromTemplate:
        storedProvenance === undefined
          ? patch.createdFromTemplate
          : storedProvenance,
      checkIns: {
        enabled: patch.checkInsChange?.enabled ?? current.checkIns.enabled,
        // Not now is recorded once: the first time stays.
        offerDismissedAt:
          current.checkIns.offerDismissedAt ??
          (patch.checkInsChange?.dismissOffer === true
            ? now.toISOString()
            : null),
      },
      activeHours:
        patch.activeHours !== undefined
          ? patch.activeHours
          : current.activeHours,
      suggestionsPerDay: patch.suggestionsPerDay ?? current.suggestionsPerDay,
    },
    brandInternalName,
  );
  // A Bot left at the defaults keeps its file as it was (CAN-10100,
  // CAN-10151, CAN-10161, CAN-10174, CAN-10495, and the check-in settings).
  const {
    workAtOnce,
    botMode,
    botModeIntroSeenAt,
    resumeAfterUsageLimits,
    triggers,
    answersTelegram,
    createdFromTemplate,
    checkIns,
    activeHours,
    suggestionsPerDay,
    ...rest
  } = settings;
  // A new record is written as read; a stored one, byte for byte.
  const writtenProvenance =
    storedProvenance === undefined
      ? (createdFromTemplate ?? undefined)
      : storedProvenance;
  // CAN-10216: a write without a triggers change keeps what is stored, as
  // stored (a newer app's, or an unreadable one, included).
  const writtenTriggers =
    triggersChange === undefined
      ? storedTriggers
      : botTriggerSettingsForStorage(triggers);
  const kept = {
    ...rest,
    ...(workAtOnce === BOT_WORK_AT_ONCE_DEFAULT ? {} : { workAtOnce }),
    ...(botMode === null ? {} : { botMode }),
    ...(resumeAfterUsageLimits ? {} : { resumeAfterUsageLimits }),
    ...(answersTelegram ? { answersTelegram } : {}),
    ...(botModeIntroSeenAt === null ? {} : { botModeIntroSeenAt }),
    ...(writtenTriggers === undefined ? {} : { triggers: writtenTriggers }),
    ...(writtenProvenance === undefined
      ? {}
      : { createdFromTemplate: writtenProvenance }),
    ...(checkIns.enabled || checkIns.offerDismissedAt !== null
      ? { checkIns }
      : {}),
    ...(isDefaultBotActiveHours(activeHours) ? {} : { activeHours }),
    ...(suggestionsPerDay === DEFAULT_BOT_SUGGESTIONS_PER_DAY
      ? {}
      : { suggestionsPerDay }),
  };
  const written =
    patch.share === undefined &&
    shareRead.status === 'malformed_share' &&
    isRecord(stored)
      ? { ...kept, share: stored.share }
      : kept;
  return {
    settings,
    text: `${JSON.stringify(written, null, 2)}\n`,
    previous: current,
  };
}

/**
 * CAN-9529 Not now, pure: the provenance after dismissing `contentHash`.
 * Rule A: refused while any Update is unfinished, whatever version it names.
 */
export function dismissedInstalledFrom(
  stored: BotInstalledFrom,
  contentHash: string,
): BotInstalledFrom | 'unchanged' | null {
  if (stored.pendingUpdate !== undefined) return null;
  return stored.dismissedContentHash === contentHash
    ? 'unchanged'
    : { ...stored, dismissedContentHash: contentHash };
}

/**
 * Not now on a shared Bot update (CAN-9529, served by core-daemon since
 * CAN-9910 B4a). The one implementation both the daemon and Electron main's
 * pre-send fallback run.
 *
 * Rule R3: Not now only hides a version this computer read from the share,
 * for the account that read it, and only while the installed copy is the one
 * that read saw. Electron main reads the share, so it answers which version
 * it last read (`seen`); the dismissal is then one compare-and-set on the
 * copy's `settings.json` (`dismissUpdate`), which writes nothing when the copy
 * changed since that read.
 */
export interface SharedBotUpdateDismissPorts {
  readonly isEnabled: () => boolean;
  /**
   * The installed copy the last read of the share saw, when `contentHash` is
   * the version that read returned for this copy and reader; otherwise null.
   */
  readonly seen: (
    botId: BotId,
    contentHash: string,
  ) => Promise<{ readonly installedContentHash: string } | null>;
  /** The settings CAS: false when nothing was written. */
  readonly dismissUpdate: (
    botId: BotId,
    expected: { readonly installedContentHash: string },
    contentHash: string,
  ) => Promise<boolean>;
}

export async function dismissSharedBotUpdate(
  ports: SharedBotUpdateDismissPorts,
  botId: BotId,
  contentHash: string,
): Promise<boolean> {
  // The default Bot is never a copy of a shared Bot.
  if (botId === APP_ADVISOR_BOT_ID) return false;
  if (!ports.isEnabled()) return false;
  const seen = await ports.seen(botId, contentHash);
  if (seen === null) return false;
  return ports.dismissUpdate(botId, seen, contentHash);
}

/**
 * The share reads behind "Update available" for a shared Bot's copy
 * (CAN-9529), served by core-daemon since CAN-9910 B4b, where they are the
 * one cache: Review's read is recorded in them too (`noteRead`/`noteGone`).
 * Electron main keeps the same reads only for when no core-daemon serves
 * the copy (its in-process fallback) and for Update's own read.
 *
 * - R1: a copy has an update iff the server's content hash is neither the
 *   version added nor the one dismissed. The state is computed on every call
 *   against the provenance read then; the cache keeps only the last hash.
 * - R2: checks, backoff and the cached hash are keyed by Bot and reader
 *   (`public`, or the signed-in account), and one check per key runs at a
 *   time. A stopped share or lost access (404/403) is `source-gone` and
 *   waits an hour; another failure reads as no update, is logged once, and
 *   waits from a minute doubling to an hour. Memory only.
 * - R3: `seen` is the hash this computer last read for the Bot and reader,
 *   with the installed copy that read saw (see `dismissSharedBotUpdate`).
 */
const SHARED_UPDATE_SUCCESS_INTERVAL_MS = 60_000;
const SHARED_UPDATE_FIRST_BACKOFF_MS = 60_000;
const SHARED_UPDATE_MAX_BACKOFF_MS = 60 * 60_000;
const SHARED_UPDATE_SOURCE_GONE_BACKOFF_MS = 60 * 60_000;
const SHARED_UPDATE_CONTENT_HASH = /^[0-9a-f]{64}$/;

/** What one read of a share returned, as the update check needs it. */
export interface SharedBotUpdateRead {
  /** The server's hash of the document. */
  readonly contentHash: string;
  /**
   * Rule I: the account whose credential read a Team or Organization share,
   * as `currentAccount` names it; null for a public share.
   */
  readonly reader: string | null;
}

/**
 * A share read's failure as the cloud answered it: an HTTP status, `login`
 * for signed out or a refused credential, undefined for anything else.
 */
export type SharedBotUpdateCloudStatus = number | 'login' | undefined;

export interface SharedBotUpdateReadDependencies {
  readonly isEnabled: () => boolean;
  /** The signed-in person's account, or null for a guest or signed out. */
  readonly currentAccount: () => Promise<string | null>;
  /**
   * Reads `source`, the share copy `botId` was added from. Throws when the
   * cloud refuses; `cloudStatus` says how.
   */
  readonly fetch: (
    source: BotSharedSource,
    botId: BotId,
  ) => Promise<SharedBotUpdateRead>;
  readonly cloudStatus: (error: unknown) => SharedBotUpdateCloudStatus;
  /** This computer's active custom Bots. */
  readonly listBotIds: () => Promise<readonly BotId[]>;
  /** A Bot's provenance, or null; throws when its settings can't be read. */
  readonly readInstalledFrom: (
    botId: BotId,
  ) => Promise<BotInstalledFrom | null>;
  readonly logCheckFailure: (error: unknown) => void;
  readonly now: () => number;
}

interface SharedUpdateCacheEntry {
  /** The server's hash at the last successful read, and the copy it saw. */
  readonly latest: {
    readonly contentHash: string;
    readonly installedContentHash: string;
  } | null;
  readonly gone: boolean;
  readonly nextCheckAt: number;
  readonly failures: number;
  readonly logged: boolean;
}

export interface SharedBotUpdateReads {
  check: (botId: BotId) => Promise<BotSharedUpdateState | null>;
  checkAll: () => Promise<Record<string, BotSharedUpdateState>>;
  /**
   * R3: the installed copy the last read of the share saw, when
   * `contentHash` is the version that read returned for this Bot and its
   * reader; otherwise null.
   */
  seen: (
    botId: BotId,
    contentHash: string,
  ) => Promise<{ readonly installedContentHash: string } | null>;
  /** R2: `public`, the signed-in account, or null when none can read it. */
  readerOf: (source: BotSharedSource) => Promise<string | null>;
  /**
   * Review's own read found the share stopped or out of reach (R2). A
   * check's read already under way when Review read records nothing.
   */
  noteGone: (botId: BotId, reader: string) => void;
  /** Review's own read of `contentHash`, for the copy it saw (R2, R3). */
  noteRead: (
    botId: BotId,
    reader: string,
    contentHash: string,
    installedContentHash: string,
  ) => void;
}

const SHARED_UPDATE_NONE: BotSharedUpdateState = { status: 'none' };
const SHARED_UPDATE_SOURCE_GONE: BotSharedUpdateState = {
  status: 'source-gone',
};

/**
 * Rule A: the copy is up to date only when it records `latest` and no
 * Update is unfinished. A pending record, whatever version it names, means
 * the copy is mid-update; only the commit that removes it ends that.
 */
export function sharedBotCopyUpToDate(
  installed: BotInstalledFrom,
  latest: string,
): boolean {
  return (
    installed.installedContentHash === latest &&
    installed.pendingUpdate === undefined
  );
}

/** Rule A: `latest` is offered; no Not now hides a copy that is mid-update. */
export function sharedBotUpdateOffered(
  installed: BotInstalledFrom,
  latest: string,
): boolean {
  return (
    !sharedBotCopyUpToDate(installed, latest) &&
    (installed.pendingUpdate !== undefined ||
      latest !== installed.dismissedContentHash)
  );
}

/** Whether the last read saw another installed copy than `installed`. */
function readOfAnotherCopy(
  entry: SharedUpdateCacheEntry,
  installed: BotInstalledFrom,
): boolean {
  return (
    entry.latest !== null &&
    entry.latest.installedContentHash !== installed.installedContentHash
  );
}

/** R1, pure: the state of `installed` given the last hash read. */
function sharedUpdateStateFor(
  installed: BotInstalledFrom,
  entry: SharedUpdateCacheEntry | undefined,
): BotSharedUpdateState {
  if (entry === undefined) return SHARED_UPDATE_NONE;
  if (entry.gone) return SHARED_UPDATE_SOURCE_GONE;
  const latest = entry.latest?.contentHash;
  if (latest === undefined || !sharedBotUpdateOffered(installed, latest))
    return SHARED_UPDATE_NONE;
  return { status: 'available', latestContentHash: latest };
}

export function createSharedBotUpdateReads(
  dependencies: SharedBotUpdateReadDependencies,
): SharedBotUpdateReads {
  const cache = new Map<string, SharedUpdateCacheEntry>();
  const inFlight = new Map<string, Promise<void>>();
  // Bumped by each note of Review's read, so a check's read that started
  // before it never replaces it with what may be an older version.
  const notes = new Map<string, number>();
  const noted = (key: string): void => {
    notes.set(key, (notes.get(key) ?? 0) + 1);
  };

  const readInstalled = async (
    botId: BotId,
  ): Promise<BotInstalledFrom | null> => {
    try {
      return await dependencies.readInstalledFrom(botId);
    } catch {
      return null;
    }
  };
  const readerOf = async (source: BotSharedSource): Promise<string | null> =>
    source.kind === 'public' ? 'public' : dependencies.currentAccount();
  const keyOf = (botId: BotId, reader: string): string =>
    `${botId}\u0000${reader}`;

  const markGone = (key: string): void => {
    cache.set(key, {
      latest: null,
      gone: true,
      nextCheckAt: dependencies.now() + SHARED_UPDATE_SOURCE_GONE_BACKOFF_MS,
      failures: 0,
      logged: false,
    });
  };
  const markRead = (
    key: string,
    contentHash: string,
    installedContentHash: string,
  ): void => {
    cache.set(key, {
      latest: { contentHash, installedContentHash },
      gone: false,
      nextCheckAt: dependencies.now() + SHARED_UPDATE_SUCCESS_INTERVAL_MS,
      failures: 0,
      logged: false,
    });
  };

  const failed = (
    key: string,
    error: unknown,
    status: SharedBotUpdateCloudStatus,
  ): void => {
    const previous = cache.get(key);
    const failures = (previous?.failures ?? 0) + 1;
    const quiet = status === 'login';
    if (!quiet && previous?.logged !== true)
      dependencies.logCheckFailure(error);
    cache.set(key, {
      latest: previous?.latest ?? null,
      gone: false,
      nextCheckAt:
        dependencies.now() +
        Math.min(
          SHARED_UPDATE_FIRST_BACKOFF_MS * 2 ** (failures - 1),
          SHARED_UPDATE_MAX_BACKOFF_MS,
        ),
      failures,
      logged: previous?.logged === true || !quiet,
    });
  };

  /** One read of the share for `key`; updates the cache, never throws. */
  const refresh = async (
    botId: BotId,
    key: string,
    reader: string,
    installed: BotInstalledFrom,
  ): Promise<void> => {
    const notesBefore = notes.get(key);
    let fetched: SharedBotUpdateRead;
    try {
      fetched = await dependencies.fetch(installed.source, botId);
    } catch (error) {
      if (notes.get(key) !== notesBefore) return;
      const status = dependencies.cloudStatus(error);
      if (status === 404 || status === 403) markGone(key);
      else failed(key, error, status);
      return;
    }
    if (notes.get(key) !== notesBefore) return;
    // R2: a read made as another account is not this key's.
    if (installed.source.kind === 'shared' && fetched.reader !== reader) return;
    if (!SHARED_UPDATE_CONTENT_HASH.test(fetched.contentHash)) {
      failed(key, new Error('Unexpected shared Bot content hash.'), undefined);
      return;
    }
    markRead(key, fetched.contentHash, installed.installedContentHash);
  };

  const check: SharedBotUpdateReads['check'] = async (botId) => {
    if (!dependencies.isEnabled()) return null;
    const installed = await readInstalled(botId);
    if (installed === null) return null;
    const reader = await readerOf(installed.source);
    if (reader === null) return SHARED_UPDATE_NONE;
    const key = keyOf(botId, reader);
    const entry = cache.get(key);
    if (
      entry === undefined ||
      dependencies.now() >= entry.nextCheckAt ||
      // The copy changed since that read (an Update elsewhere, such as
      // main's): read again now, unless the share is backing off.
      (entry.failures === 0 && readOfAnotherCopy(entry, installed))
    ) {
      let running = inFlight.get(key);
      if (running === undefined) {
        running = refresh(botId, key, reader, installed);
        inFlight.set(key, running);
        void running.finally(() => {
          if (inFlight.get(key) === running) inFlight.delete(key);
        });
      }
      await running;
    }
    // R1: against the provenance as it is now (a Not now meanwhile). A
    // read that saw another copy offers nothing: it may name an older
    // version than the copy now is.
    const now = await readInstalled(botId);
    if (now === null) return null;
    const latest = cache.get(key);
    return latest !== undefined && readOfAnotherCopy(latest, now)
      ? SHARED_UPDATE_NONE
      : sharedUpdateStateFor(now, latest);
  };

  const seen: SharedBotUpdateReads['seen'] = async (botId, contentHash) => {
    if (!dependencies.isEnabled()) return null;
    const installed = await readInstalled(botId);
    if (installed === null) return null;
    const reader = await readerOf(installed.source);
    if (reader === null) return null;
    const latest = cache.get(keyOf(botId, reader))?.latest;
    if (latest === undefined || latest === null) return null;
    if (latest.contentHash !== contentHash) return null;
    return { installedContentHash: latest.installedContentHash };
  };

  return {
    check,
    checkAll: async () => {
      const updates: Record<string, BotSharedUpdateState> = {};
      if (!dependencies.isEnabled()) return updates;
      // One at a time: a background read per copy, off the startup path.
      for (const botId of await dependencies.listBotIds()) {
        const state = await check(botId);
        if (state !== null) updates[botId] = state;
      }
      return updates;
    },
    seen,
    readerOf,
    noteGone: (botId, reader) => {
      const key = keyOf(botId, reader);
      noted(key);
      markGone(key);
    },
    noteRead: (botId, reader, contentHash, installedContentHash) => {
      const key = keyOf(botId, reader);
      noted(key);
      markRead(key, contentHash, installedContentHash);
    },
  };
}

/** The key of what was last reported for a copy's update state. */
function sharedUpdateStateKey(state: BotSharedUpdateState | null): string {
  if (state === null) return 'none';
  return state.status === 'available'
    ? `available:${state.latestContentHash}`
    : state.status;
}

/**
 * Tells the windows when a copy's state differs from the last one reported,
 * so a check or a Not now in one window reaches the others. A window's
 * re-check reads the cache and reports no change, so it ends there. A
 * caller that announces the change itself passes `notifyChange: false`.
 */
export function createSharedBotUpdateReporter(
  notify: () => void,
): (
  states: Readonly<Record<string, BotSharedUpdateState | null>>,
  notifyChange?: boolean,
) => void {
  const reported = new Map<string, string>();
  return (states, notifyChange = true) => {
    let changed = false;
    for (const [botId, state] of Object.entries(states)) {
      const key = sharedUpdateStateKey(state);
      if ((reported.get(botId) ?? 'none') !== key) changed = true;
      reported.set(botId, key);
    }
    if (changed && notifyChange) notify();
  };
}

export interface BotSettingsStore {
  read(botId: BotId): Promise<BotSettingsFile>;
  readForArchive(
    botId: BotId,
    options?: {
      readonly strictRead?: boolean;
      readonly strictProvenance?: boolean;
    },
  ): Promise<BotSettingsFile>;
  readShareForCleanup(botId: BotId): Promise<BotShareCleanupRead>;
  update(
    botId: BotId,
    patch: BotSettingsPatch,
    options?: BotSettingsWriteOptions,
  ): Promise<BotSettingsFile>;
  updateInstalledFrom(
    botId: BotId,
    expectedInstalledContentHash: string,
    change: (stored: BotInstalledFrom) => BotInstalledFrom | 'unchanged' | null,
  ): Promise<boolean>;
  dismissUpdate(
    botId: BotId,
    expected: { readonly installedContentHash: string },
    contentHash: string,
  ): Promise<boolean>;
  recordShare(
    botId: BotId,
    share: BotShareRecord | null,
    options?: BotShareRecordOptions,
  ): Promise<BotSettingsFile>;
  /**
   * CAN-10161: records that the one-time Autopilot card showed in the Bot's
   * chat. `recorded` is true only when no time was stored before this write,
   * decided under the same lock, so a retry, a second window or a second
   * process never shows the card twice. Refusals throw as `update` does.
   */
  recordBotModeIntroSeen(
    botId: BotId,
    now?: Date,
  ): Promise<{
    readonly botModeIntroSeenAt: string;
    readonly recorded: boolean;
  }>;
}

/**
 * CAN-10491: records the template a new Bot was created from, for
 * `core.bots.settings.save` kind `templateProvenance` in either host.
 * CAN-10567: `snapshot` is what main resolved; core never looks a template
 * up. One that fails `checkBotTemplateSnapshot` is refused with a fixed
 * reason before anything is written. A Bot that already records a template
 * keeps it as stored, and the answer is what is stored.
 */
export async function saveBotTemplateProvenance(
  store: Pick<BotSettingsStore, 'update'>,
  botId: BotId,
  snapshot: unknown,
): Promise<BotTemplateProvenance | null> {
  const provenance = checkBotTemplateSnapshot(snapshot);
  if (provenance === undefined) throw new BotRegistryError('invalid_input');
  const saved = await store.update(
    botId,
    { createdFromTemplate: provenance },
    { durable: true },
  );
  return saved.createdFromTemplate;
}

/**
 * CAN-10646: the one read of a Bot's triggers for display
 * (`core.bots.triggers.get`), every live Bot's, the default Bot's included.
 * The store decides whether it can be read now (the Bots gate; an active
 * custom home). Only what every Bot owns in its Bot settings file is
 * answered: the default Bot's other settings have their own owners, and it
 * has no Answer Telegram switch (it answers every Telegram message no other
 * Bot takes), so `answersTelegram` is absent for it.
 */
export async function readBotTriggerView(
  store: Pick<BotSettingsStore, 'read'>,
  botId: BotId,
): Promise<BotTriggersGetResult> {
  const stored = await store.read(botId);
  return {
    triggers: stored.triggers,
    ...(botId === APP_ADVISOR_BOT_ID
      ? {}
      : { answersTelegram: stored.answersTelegram }),
    createdFromTemplate: stored.createdFromTemplate,
  };
}

/**
 * CAN-10646: what `core.bots.settings.save` writes for the default Bot. Its
 * instructions, plugins, mode and retention have their own owners (its
 * Defaults tab), so its own Bot settings are only these: its triggers and
 * its check-in settings (every Bot has a work record and check-ins).
 */
const DEFAULT_BOT_SETTINGS_KINDS: ReadonlySet<BotSettingsSaveParams['kind']> =
  new Set(['triggers', 'checkIns', 'activeHours', 'suggestionsPerDay']);

/** The one check every `core.bots.settings.save` host runs first. */
export function assertBotSettingsKindWritable(
  botId: BotId,
  kind: BotSettingsSaveParams['kind'],
): void {
  if (botId === APP_ADVISOR_BOT_ID && !DEFAULT_BOT_SETTINGS_KINDS.has(kind))
    throw new BotRegistryError('default_bot_protected');
}

export interface BotSettingsStoreDependencies {
  readonly home: BotHomeService;
  readonly brandInternalName?: string;
  readonly syncDirectory?: (directoryPath: string) => Promise<void>;
  readonly settingsFilePath?: (botId: BotId) => string;
  readonly writeAtomically?: (
    filePath: string,
    contents: string,
    options?: { readonly mode?: number; readonly durable?: boolean },
  ) => Promise<void>;
  /** The clock a triggers write stamps Gmail's `since` with. */
  readonly now?: () => Date;
}

export function createBotSettingsStore(
  dependencies: BotSettingsStoreDependencies,
): BotSettingsStore {
  const { home, brandInternalName, syncDirectory } = dependencies;
  const clock = dependencies.now ?? ((): Date => new Date());
  const customSettingsFilePath =
    dependencies.settingsFilePath ??
    ((botId: BotId): string => home.customBotSettingsFilePath(botId));
  // CAN-10646: the one place that says where a Bot's settings live and
  // whether they can be read or written now. The default Bot can't be
  // archived or deleted, so only the Bots gate applies to it.
  const settingsFilePath = (botId: BotId): string =>
    botId === APP_ADVISOR_BOT_ID
      ? home.defaultBotSettingsFilePath()
      : customSettingsFilePath(botId);
  const assertAvailable = async (
    botId: BotId,
    options?: BotHomeAvailabilityOptions,
  ): Promise<void> => {
    if (botId === APP_ADVISOR_BOT_ID) home.assertDefaultBotSettingsAvailable();
    else await home.assertCustomBotHomeAvailable(botId, options);
  };
  const writeAtomically =
    dependencies.writeAtomically ??
    ((
      filePath: string,
      contents: string,
      options?: { readonly mode?: number; readonly durable?: boolean },
    ): Promise<void> =>
      writeBotFileAtomically(filePath, contents, {
        ...options,
        ...(syncDirectory && { syncDirectory }),
      }));

  async function readSettingsText(botId: BotId): Promise<string | null> {
    const filePath = settingsFilePath(botId);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(filePath);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null;
      throw error;
    }
    if (!info.isFile()) {
      throw new BotSettingsUnreadableError();
    }
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(
        filePath,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return null;
      if (errorCode(error) === 'ELOOP') throw new BotSettingsUnreadableError();
      throw error;
    }
    try {
      const fdStats = await handle.stat();
      if (
        !fdStats.isFile() ||
        fdStats.dev !== info.dev ||
        fdStats.ino !== info.ino
      ) {
        throw new BotSettingsUnreadableError();
      }
      return await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  }

  async function readStoredBotSettings(
    botId: BotId,
    {
      strict,
      strictProvenance,
    }: { readonly strict: boolean; readonly strictProvenance: boolean } = {
      strict: false,
      strictProvenance: false,
    },
  ): Promise<BotSettingsFile> {
    const raw = await readSettingsText(botId);
    if (raw === null) return normalizeBotSettings(undefined, brandInternalName);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      if (strict) throw error;
      parsed = undefined;
    }
    if (
      strictProvenance &&
      (!isRecord(parsed) ||
        (parsed.installedFrom !== undefined &&
          parsed.installedFrom !== null &&
          normalizeBotInstalledFrom(parsed.installedFrom) === null))
    )
      throw new BotSettingsUnreadableError();
    return normalizeBotSettings(parsed, brandInternalName);
  }

  async function writeBotSettings(
    botId: BotId,
    patch: BotSettingsPatch,
    assertAvailable: () => Promise<unknown>,
    durable = false,
    existingOnly = false,
    observePrevious?: (previous: BotSettingsFile) => void,
  ): Promise<BotSettingsFile> {
    // CAN-9808: an existing-only write (a share-record clear) never creates
    // the folder, the settings file or the lock's folder. With the file or
    // folder gone (a purge removed them), there is no record to clear. It
    // then answers the defaults, not a stored file; its one caller ignores
    // the answer.
    const unchanged = (): BotSettingsFile =>
      botSettingsForWrite(null, patch, brandInternalName).settings;
    const locked = async (
      filePath: string,
      operation: () => Promise<BotSettingsFile>,
    ): Promise<BotSettingsFile> => {
      if (!existingOnly) return withBotFileLock(filePath, operation);
      try {
        return await withBotFileLock(filePath, operation, {
          createDirectory: false,
        });
      } catch (error) {
        // Only a folder that is really gone means nothing to clear.
        if (
          errorCode(error) === 'ENOENT' &&
          (await lstat(dirname(filePath)).then(
            () => false,
            (missing: unknown) => errorCode(missing) === 'ENOENT',
          ))
        )
          return unchanged();
        throw error;
      }
    };
    return home.customHomeQueue(botId)(async () => {
      await assertAvailable();
      const filePath = settingsFilePath(botId);
      if (!existingOnly) await mkdir(dirname(filePath), { recursive: true });
      await assertAvailable();
      return locked(filePath, async () => {
        await assertAvailable();
        let raw: string | null;
        try {
          raw = await readSettingsText(botId);
        } catch {
          throw new BotSettingsUnreadableError();
        }
        if (existingOnly && raw === null) return unchanged();
        const { settings, text, previous } = botSettingsForWrite(
          raw,
          patch,
          brandInternalName,
          clock(),
        );
        observePrevious?.(previous);
        if (!existingOnly) await mkdir(dirname(filePath), { recursive: true });
        await assertAvailable();
        if (durable) {
          await writeAtomically(filePath, text, {
            mode: 0o600,
            durable: true,
          });
          return settings;
        }
        const tempPath = join(
          dirname(filePath),
          `.settings-${randomUUID()}.tmp`,
        );
        try {
          await writeFile(tempPath, text, {
            encoding: 'utf8',
            flag: 'wx',
            mode: 0o600,
          });
          await renameBotFile(tempPath, filePath);
        } catch (error) {
          await rm(tempPath, { force: true }).catch(() => undefined);
          throw error;
        }
        return settings;
      });
    });
  }

  const updateInstalledFrom: BotSettingsStore['updateInstalledFrom'] = (
    botId,
    expectedInstalledContentHash,
    change,
  ) =>
    home.customHomeQueue(botId)(async () => {
      await home.assertCustomBotHomeAvailable(botId);
      const filePath = settingsFilePath(botId);
      const initialRaw = await readSettingsText(botId);
      if (initialRaw === null) return false;
      return withBotFileLock(filePath, async () => {
        await home.assertCustomBotHomeAvailable(botId);
        const raw = await readSettingsText(botId);
        if (raw === null) return false;
        let stored: unknown;
        try {
          stored = JSON.parse(raw);
        } catch {
          return false;
        }
        const installedFrom = isRecord(stored)
          ? normalizeBotInstalledFrom(stored.installedFrom)
          : null;
        if (
          installedFrom?.installedContentHash !== expectedInstalledContentHash
        )
          return false;
        const next = change(installedFrom);
        if (next === null) return false;
        if (next === 'unchanged') return true;
        const { text } = botSettingsForWrite(
          raw,
          { installedFrom: next },
          brandInternalName,
        );
        await writeAtomically(filePath, text, {
          mode: 0o600,
          durable: true,
        });
        return true;
      });
    });

  return {
    read: async (botId) => {
      await assertAvailable(botId);
      return home.customHomeQueue(botId)(() => readStoredBotSettings(botId));
    },
    readForArchive: async (botId, options) => {
      if (botId === APP_ADVISOR_BOT_ID) await assertAvailable(botId);
      else
        await home.guardCustomBotStorage(projectIdForBotId(botId), [
          settingsFilePath(botId),
        ]);
      return home.customHomeQueue(botId)(() =>
        readStoredBotSettings(botId, {
          strict: options?.strictRead === true,
          strictProvenance: options?.strictProvenance === true,
        }),
      );
    },
    readShareForCleanup: async (botId) => {
      const filePath = settingsFilePath(botId);
      try {
        await home.guardCustomBotStorage(projectIdForBotId(botId), [filePath]);
      } catch (error) {
        if (errorCode(error) !== undefined) return { status: 'unreadable' };
        throw error;
      }
      return home.customHomeQueue(botId)(
        async (): Promise<BotShareCleanupRead> => {
          let raw: string | null;
          try {
            raw = await readSettingsText(botId);
          } catch {
            return { status: 'unreadable' };
          }
          if (raw === null) return { status: 'read', share: null };
          return parseBotShareForCleanup(raw);
        },
      );
    },
    update: (botId, patch, options) =>
      writeBotSettings(
        botId,
        patch,
        () => assertAvailable(botId, options),
        options?.durable === true,
      ),
    recordBotModeIntroSeen: async (botId, now = new Date()) => {
      const stored: { before: string | null } = { before: null };
      const saved = await writeBotSettings(
        botId,
        { botModeIntroSeenAt: now.toISOString() },
        () => home.assertCustomBotHomeAvailable(botId),
        true,
        false,
        (previous) => {
          stored.before = previous.botModeIntroSeenAt;
        },
      );
      return {
        botModeIntroSeenAt: saved.botModeIntroSeenAt ?? now.toISOString(),
        recorded: stored.before === null,
      };
    },
    updateInstalledFrom,
    dismissUpdate: (botId, expected, contentHash) =>
      updateInstalledFrom(botId, expected.installedContentHash, (stored) =>
        dismissedInstalledFrom(stored, contentHash),
      ),
    recordShare: (botId, share, options) => {
      // CAN-9808: only a clear passes on a retained deleted Bot. A clear
      // passed `allowDeleted` (live, archived or deleted) only rewrites a
      // settings file that is still there; without one there is no record.
      const allowDeleted = share === null && options?.allowDeleted === true;
      return writeBotSettings(
        botId,
        { share },
        () =>
          home.assertCustomBotHomeAvailableForShareRecord(botId, {
            allowArchived: options?.allowArchived === true,
            allowDeleted,
          }),
        false,
        allowDeleted,
      );
    },
  };
}
