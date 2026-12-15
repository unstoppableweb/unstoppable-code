import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  APP_ADVISOR_BOT_ID,
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  botIdForProjectId,
  isBotId,
  isBotProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { readPreferencesEnvelopeRecord } from '@canopy/protocol/preferences';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import { parseRegistryFile } from '../bots/registry-store';
import { validateId } from '../identifiers';
import {
  readWorkspaceIndex,
  readWorkspaceManifest,
} from '../workspace/read-formats';
import type {
  BotMemoryTurn,
  BotPinnedMemoryAccess,
  CoreMemoryPolicyPort,
  LocalMemoryPolicy,
} from './tools-handlers';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const PREFERENCES_FILE_NAME = 'preferences.json';
const LAST_GOOD_PREFERENCES_FILE_NAME = 'preferences.last-good.json';
const BOTS_REGISTRY_FILE_NAME = 'bots.json';

export interface DaemonLocalMemoryPolicyOptions {
  readonly dataRoot: string;
  /**
   * Whether the `bots` Labs experiment is enabled now. Absent, Bots stay off
   * (fail closed: default Bot resolves `unscoped`, custom Bots `blocked`,
   * `memoryBots()` returns `[]`).
   */
  readonly isBotsEnabled?: () => boolean | Promise<boolean>;
  /**
   * Host turn-origin check for Bot chats (R8-D02). Absent fails closed so no
   * caller reaches a Bot's memory without an authenticated local-person turn.
   */
  readonly isLocalPersonBotTurn?: (turn: BotMemoryTurn) => Promise<boolean>;
  /** Optional pinned-project read access for Bots. */
  readonly pinnedMemory?: BotPinnedMemoryAccess;
  /** Optional file reader override for tests. */
  readonly readFile?: (path: string) => Promise<string>;
  readonly isReadOnlyError?: (error: unknown) => boolean;
  readonly isBotUnavailableError?: (error: unknown) => boolean;
  readonly isPathNotContainedError?: (error: unknown) => boolean;
}

function isEnoent(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

async function readText(
  read: (path: string) => Promise<string>,
  path: string,
): Promise<string | null> {
  try {
    return await read(path);
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

/**
 * Reads `localMemoryEnabled` from `preferences.json` (or `preferences.last-good.json`
 * if the primary is absent/unusable), matching Electron main's preference reader.
 * Defaults to `true` when neither file carries a valid envelope.
 */
async function readLocalMemoryEnabled(
  dataRoot: string,
  read: (path: string) => Promise<string>,
): Promise<boolean> {
  for (const name of [PREFERENCES_FILE_NAME, LAST_GOOD_PREFERENCES_FILE_NAME]) {
    let raw: string;
    try {
      raw = await read(join(dataRoot, name));
    } catch {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const record = readPreferencesEnvelopeRecord(parsed);
    if (!record) continue;
    return typeof record.localMemoryEnabled === 'boolean'
      ? record.localMemoryEnabled
      : true;
  }
  return true;
}

/**
 * Maps legacy sentinel chat project IDs (`plan-explore-chat`, `code-review-chat`,
 * `standalone-chat`) to their real workspace ID, matching Electron main's
 * `resolveMemoryWorkspaceId`. Returns `null` when no real target is registered.
 */
async function resolveMemoryWorkspaceId(
  dataRoot: string,
  options: { projectId: string; worktreeId: string },
  read: (path: string) => Promise<string>,
): Promise<string | null> {
  if (options.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID) {
    const raw = await readText(
      read,
      join(dataRoot, 'plan-explore-chats', 'registry.json'),
    ).catch(() => null);
    if (raw === null) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        !isRecord(parsed) ||
        parsed.version !== 1 ||
        !isRecord(parsed.targets) ||
        !hasOwn(parsed.targets, options.worktreeId)
      ) {
        return null;
      }
      const target = parsed.targets[options.worktreeId];
      return isRecord(target) && typeof target.projectId === 'string'
        ? target.projectId
        : null;
    } catch {
      return null;
    }
  }
  if (options.projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
    // Match desktop's `getCodeReviewRegistryFilePath()` / `isAppManagedChatWorkspace`:
    // app-managed (`app-workspaces/code-review-chat/chats/registry.json`) unless
    // `workspaces/index.json` indexes `code-review-chat` as a user workspace.
    let useIndexedWorkspaceRoot = false;
    try {
      const indexRaw = await readText(
        read,
        join(dataRoot, 'workspaces', 'index.json'),
      );
      if (indexRaw !== null) {
        const index = readWorkspaceIndex(
          { state: 'present', raw: indexRaw },
          () => undefined,
        );
        if (
          index.authority === 'ok' &&
          index.rawEntriesById.has(CODE_REVIEW_CHAT_PROJECT_ID)
        ) {
          useIndexedWorkspaceRoot = true;
        }
      }
    } catch {
      // Fall through to app-managed default when the index cannot be read.
    }
    const registryPath = join(
      dataRoot,
      useIndexedWorkspaceRoot ? 'workspaces' : 'app-workspaces',
      CODE_REVIEW_CHAT_PROJECT_ID,
      'chats',
      'registry.json',
    );
    const raw = await readText(read, registryPath).catch(() => null);
    if (raw === null) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (
        !isRecord(parsed) ||
        parsed.version !== 1 ||
        !isRecord(parsed.targets) ||
        !hasOwn(parsed.targets, options.worktreeId)
      ) {
        return null;
      }
      const target = parsed.targets[options.worktreeId];
      if (
        !isRecord(target) ||
        typeof target.projectId !== 'string' ||
        target.state === 'retiring' ||
        target.detached === true
      ) {
        return null;
      }
      return target.projectId;
    } catch {
      return null;
    }
  }
  if (options.projectId === STANDALONE_CHAT_PROJECT_ID) {
    return options.worktreeId;
  }
  return options.projectId;
}

type WorkspaceConfigMemoryRead =
  | {
      readonly ok: true;
      readonly privateMemory: boolean;
      readonly owner?: { organizationId: string; projectId: string };
    }
  | { readonly ok: false };

/**
 * Strict read-only inspection of `<dataRoot>/workspaces/<workspaceId>/workspace.json`
 * for local memory policy, failing closed on missing/unreadable/malformed
 * `owner` or `privateMemory` fields (mirroring `readWorkspaceConfigDetailed`).
 */
async function readWorkspaceMemoryPolicy(
  dataRoot: string,
  workspaceId: string,
  read: (path: string) => Promise<string>,
): Promise<WorkspaceConfigMemoryRead> {
  try {
    validateId(workspaceId, 'workspaceId');
  } catch {
    return { ok: false };
  }
  let raw: string;
  try {
    raw = await read(
      join(dataRoot, 'workspaces', workspaceId, 'workspace.json'),
    );
  } catch {
    return { ok: false };
  }
  const manifest = readWorkspaceManifest({ state: 'present', raw });
  if (manifest.authority !== 'ok') return { ok: false };
  const parsed = manifest.document;
  const ownerClassification = classifyPersistedWorkspaceOwner(parsed.owner);
  if (ownerClassification.kind === 'malformed') return { ok: false };
  const memoryMalformed =
    (parsed.privateMemory !== undefined &&
      typeof parsed.privateMemory !== 'boolean') ||
    (parsed.privateMemoryManagedBy !== undefined &&
      parsed.privateMemoryManagedBy !== 'organization') ||
    (parsed.privateMemoryManagedBy === 'organization' &&
      typeof parsed.privateMemory !== 'boolean');
  if (memoryMalformed) return { ok: false };
  return {
    ok: true,
    privateMemory: parsed.privateMemory === true,
    ...(ownerClassification.kind === 'organization'
      ? {
          owner: {
            organizationId: ownerClassification.owner.organizationId,
            projectId: ownerClassification.owner.projectId,
          },
        }
      : {}),
  };
}

type BotRegistryReadResult =
  | { readonly status: 'ok'; readonly botIds: readonly BotId[] }
  | { readonly status: 'unreadable' | 'unsupported' };

/**
 * Strict read-only inspection of `<dataRoot>/bots.json` through the canonical
 * registry decoder (`parseRegistryFile`), so admission accepts every format
 * the current writer emits (version 1, and version 2 once an image avatar is
 * stored) and refuses exactly what `loadForRead()` refuses: an absent file
 * exposes only the default Bot; newer files are unsupported; duplicate,
 * malformed-kind, or invalid-receipt files fail closed.
 */
async function readActiveBotIds(
  dataRoot: string,
  read: (path: string) => Promise<string>,
): Promise<BotRegistryReadResult> {
  let raw: string | null;
  try {
    raw = await readText(read, join(dataRoot, BOTS_REGISTRY_FILE_NAME));
  } catch {
    return { status: 'unreadable' };
  }
  if (raw === null) {
    return { status: 'ok', botIds: [APP_ADVISOR_BOT_ID] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'unreadable' };
  }
  const decoded = parseRegistryFile(parsed);
  if (decoded.kind === 'newer') return { status: 'unsupported' };
  if (decoded.kind !== 'valid' || !isRecord(parsed)) {
    return { status: 'unreadable' };
  }
  const activeCustom: BotId[] = [];
  for (const record of decoded.records) {
    if (!isBotId(record.botId)) return { status: 'unreadable' };
    if (record.botId !== APP_ADVISOR_BOT_ID && record.deletedAt === null) {
      activeCustom.push(record.botId);
    }
  }
  // The decoder restores the default Bot; admission keeps refusing a stored
  // default that carries a tombstone, as before.
  const storedBots: unknown = parsed.bots;
  const storedDefault: unknown = Array.isArray(storedBots)
    ? (storedBots as readonly unknown[]).find(
        (entry) => isRecord(entry) && entry.botId === APP_ADVISOR_BOT_ID,
      )
    : undefined;
  const defaultDeleted =
    isRecord(storedDefault) &&
    storedDefault.deletedAt !== null &&
    storedDefault.deletedAt !== undefined;
  const botIds: BotId[] = [];
  if (!defaultDeleted) botIds.push(APP_ADVISOR_BOT_ID);
  botIds.push(...activeCustom);
  return { status: 'ok', botIds };
}

/**
 * Daemon-side read-only local memory policy over `<dataRoot>`: reads
 * `preferences.json`, sentinel registries, `workspace.json`, and `bots.json`
 * directly with the same fail-closed semantics as Electron main.
 */
export function createDaemonLocalMemoryPolicy(
  options: DaemonLocalMemoryPolicyOptions,
): CoreMemoryPolicyPort {
  const read =
    options.readFile ??
    ((path: string): Promise<string> => readFile(path, 'utf8'));
  const botsEnabled = async (): Promise<boolean> => {
    if (options.isBotsEnabled === undefined) return false;
    try {
      return (await options.isBotsEnabled()) === true;
    } catch {
      return false;
    }
  };

  async function botMemoryPolicy(
    projectId: string,
  ): Promise<LocalMemoryPolicy> {
    const isDefault = projectId === APP_ADVISOR_PROJECT_ID;
    const blocked: LocalMemoryPolicy = {
      kind: 'blocked',
      workspaceId: projectId,
    };
    const botId = botIdForProjectId(projectId);
    if (botId === null) return blocked;
    if (!(await botsEnabled())) {
      return isDefault ? { kind: 'unscoped' } : blocked;
    }
    const registry = await readActiveBotIds(options.dataRoot, read);
    if (
      registry.status !== 'ok' ||
      !registry.botIds.includes(botId) ||
      !(await botsEnabled())
    ) {
      return blocked;
    }
    return { kind: 'bot', botId };
  }

  return {
    enabled: () => readLocalMemoryEnabled(options.dataRoot, read),
    policy: async (location) => {
      if (isBotProjectId(location.projectId)) {
        return botMemoryPolicy(location.projectId);
      }
      let workspaceId: string | null;
      try {
        workspaceId = await resolveMemoryWorkspaceId(
          options.dataRoot,
          location,
          read,
        );
      } catch {
        return { kind: 'blocked', workspaceId: location.projectId };
      }
      if (workspaceId === null) {
        if (
          location.projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
          location.projectId === CODE_REVIEW_CHAT_PROJECT_ID
        ) {
          return { kind: 'blocked', workspaceId: location.projectId };
        }
        return { kind: 'unscoped' };
      }
      const workspace = await readWorkspaceMemoryPolicy(
        options.dataRoot,
        workspaceId,
        read,
      );
      if (!workspace.ok) return { kind: 'blocked', workspaceId };
      return {
        kind: 'scoped',
        workspaceId,
        privateMemory: workspace.privateMemory,
        ...(workspace.owner !== undefined ? { owner: workspace.owner } : {}),
      };
    },
    ...(options.isLocalPersonBotTurn !== undefined
      ? { isLocalPersonBotTurn: options.isLocalPersonBotTurn }
      : {}),
    ...(options.pinnedMemory !== undefined
      ? { pinnedMemory: options.pinnedMemory }
      : {}),
    memoryBots: async (): Promise<readonly BotId[]> => {
      if (!(await botsEnabled())) return [];
      const registry = await readActiveBotIds(options.dataRoot, read);
      if (registry.status !== 'ok') {
        throw new Error('Bot registry could not be read.');
      }
      return (await botsEnabled()) ? registry.botIds : [];
    },
    ...(options.isReadOnlyError !== undefined
      ? { isReadOnlyError: options.isReadOnlyError }
      : {}),
    ...(options.isBotUnavailableError !== undefined
      ? { isBotUnavailableError: options.isBotUnavailableError }
      : {}),
    ...(options.isPathNotContainedError !== undefined
      ? { isPathNotContainedError: options.isPathNotContainedError }
      : {}),
  };
}
