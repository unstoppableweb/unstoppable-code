import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { ChatForkAddress } from '@canopy/core-runtime/node/chat/state/lib/chat-fork-projection';
import {
  parseChatContinuationSeed,
  type ChatContinuationSeed,
} from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import {
  isBoundedCanopyJsonValue,
  type CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';

type ForkParams = CanopyInstructionParams<'core.chat.fork'>;

export const DAEMON_CHAT_FORK_UNSERVED_FIELDS = [
  'action.cloneMode',
  'action.destinationCreate',
  'action.fastMode',
] as const;

function isHarnessSwitchFork({ action }: ForkParams): boolean {
  const seed: unknown = action.destinationCreate?.seedTab;
  return (
    action.cloneMode === 'continuation' &&
    isRecord(seed) &&
    isRecord(seed.forkedFrom) &&
    seed.forkedFrom.continuedFromProvider !== undefined
  );
}

export function unservedForkFields(params: ForkParams): string[] {
  const { action } = params;
  const served: ReadonlySet<string> = new Set(
    isHarnessSwitchFork(params)
      ? ['action.cloneMode', 'action.destinationCreate']
      : [],
  );
  return [
    ...(params.revision === undefined ? [] : ['revision']),
    ...DAEMON_CHAT_FORK_UNSERVED_FIELDS.filter(
      (field) =>
        !served.has(field) &&
        action[field.slice('action.'.length) as keyof typeof action] !==
          undefined,
    ),
  ];
}

export interface HarnessSwitch {
  readonly atMessageId: string;
  readonly seed: ChatContinuationSeed;
}

export function readHarnessSwitch(
  params: ForkParams,
): HarnessSwitch | undefined {
  if (!isHarnessSwitchFork(params)) return undefined;
  const {
    sourceTabId,
    targetTabId,
    atMessageId,
    destinationCreate,
    sourceSdkSessionId,
  } = params.action;
  const parsed = parseChatContinuationSeed(destinationCreate?.seedTab, {
    sourceTabId,
    targetTabId,
  });
  const refused = [
    ...(atMessageId === undefined ? ['action.atMessageId'] : []),
    ...(sourceSdkSessionId === undefined ? [] : ['action.sourceSdkSessionId']),
    ...(destinationCreate?.tabId === targetTabId
      ? []
      : ['action.destinationCreate.tabId']),
    ...(destinationCreate?.seedFileRef === undefined
      ? []
      : ['action.destinationCreate.seedFileRef']),
    ...('refused' in parsed
      ? parsed.refused.map(
          (field) => `action.destinationCreate.seedTab.${field}`,
        )
      : []),
  ];
  if ('refused' in parsed || atMessageId === undefined || refused.length > 0)
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: "The continued chat's details are invalid.",
      details: { reason: 'continuation_seed', fields: refused },
      retry: { kind: 'never' },
    });
  return { atMessageId, seed: parsed.seed };
}

export function continuationPluginsUnnamed(
  message: string,
  selections: ChatTabPluginSelections,
): CanopyOperationError {
  const pluginSelections: unknown = JSON.parse(JSON.stringify(selections));
  const details = { reason: 'continuation_plugins', pluginSelections };
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    details: isBoundedCanopyJsonValue(details)
      ? details
      : { reason: 'continuation_plugins' },
    retry: { kind: 'never' },
  });
}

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

export function projectChatAddress(
  workspaceId: string,
  worktreeId: string,
  chatId: string,
): ChatForkAddress {
  return { projectId: workspaceId, taskId: worktreeId, chatId };
}
