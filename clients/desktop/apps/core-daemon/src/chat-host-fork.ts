import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import type { ChatForkAddress } from '@canopy/core-runtime/node/chat/state/lib/chat-fork-projection';
import type { CanopyInstructionParams } from '@canopy/protocol/canopy-core';

/**
 * The daemon side of `core.chat.fork` (CAN-9199 S21): which fork fields it
 * serves, and the agent address a forked chat is told about.
 *
 * Served: an ordinary fork in the source's own scope, optionally at a
 * message. The rest refuse `capability_unavailable` with
 * `details.reason: 'unserved'`, naming the fields, because their effects
 * live in Electron main: a destination seed (`action.destinationCreate`)
 * needs main's seed validators, a carried session id
 * (`action.sourceSdkSessionId`) and a sync warning (`action.syncWarning`)
 * come from main's Claude terminal sessions, a `continuation` clone carries
 * main's handoff summary and an `in-place` continue, `fastMode` and
 * `revision` belong to the web core.
 */

type ForkParams = CanopyInstructionParams<'core.chat.fork'>;

export const DAEMON_CHAT_FORK_UNSERVED_FIELDS = [
  'action.cloneMode',
  'action.destinationCreate',
  'action.fastMode',
  'action.sourceSdkSessionId',
  'action.syncWarning',
] as const;

/** The fork fields the daemon does not serve that `params` sets. */
export function unservedForkFields(params: ForkParams): string[] {
  const { action } = params;
  return [
    ...(params.revision === undefined ? [] : ['revision']),
    ...DAEMON_CHAT_FORK_UNSERVED_FIELDS.filter(
      (field) =>
        action[field.slice('action.'.length) as keyof typeof action] !==
        undefined,
    ),
  ];
}

/** Electron main's cowork id map (`cowork_migration_map`), read only. */
const COWORK_MIGRATION_MAP_FILE = 'cowork-migration.json';
const MAX_COWORK_MAP_BYTES = 4 * 1024 * 1024;

export class CoworkAddressUnavailableError extends Error {
  constructor() {
    super('The chat address map is unreadable.');
    this.name = 'CoworkAddressUnavailableError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The cowork workspace id a legacy chat project's address names, as Electron
 * main's `resolveCoworkWorkspaceId`. A missing map maps nothing. A map that
 * is a link, not a regular file, too large, damaged or of a newer version
 * throws, so the fork refuses rather than tell the chat a wrong address.
 *
 * The path is checked with `lstat` before it is opened, so a link (on every
 * platform, Windows included, where `O_NOFOLLOW` does not exist) or a FIFO is
 * refused without an `open` that could follow or block. The open is also
 * nonblocking and no-follow where the platform has those flags, and the
 * opened handle must be the same file `lstat` saw, so a swap between the two
 * refuses too.
 */
export async function readCoworkWorkspaceId(
  dataRoot: string,
  projectId: string,
): Promise<string> {
  const path = join(dataRoot, COWORK_MIGRATION_MAP_FILE);
  let seen;
  try {
    seen = await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return projectId;
    throw new CoworkAddressUnavailableError();
  }
  if (!seen.isFile()) throw new CoworkAddressUnavailableError();
  let handle;
  try {
    handle = await open(
      path,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    throw new CoworkAddressUnavailableError();
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (
      !stat.isFile() ||
      stat.dev !== seen.dev ||
      stat.ino !== seen.ino ||
      stat.size > BigInt(MAX_COWORK_MAP_BYTES)
    )
      throw new CoworkAddressUnavailableError();
    let value: unknown;
    try {
      value = JSON.parse(await handle.readFile('utf8'));
    } catch {
      throw new CoworkAddressUnavailableError();
    }
    if (!isRecord(value) || value.version !== 1 || !isRecord(value.idMap))
      throw new CoworkAddressUnavailableError();
    const mapped = Object.prototype.hasOwnProperty.call(value.idMap, projectId)
      ? value.idMap[projectId]
      : undefined;
    return typeof mapped === 'string' ? mapped : projectId;
  } finally {
    await handle.close();
  }
}

/** A project chat's agent address, as Electron main's `agentChatAddress`. */
export function projectChatAddress(
  workspaceId: string,
  worktreeId: string,
  chatId: string,
): ChatForkAddress {
  return { projectId: workspaceId, taskId: worktreeId, chatId };
}
