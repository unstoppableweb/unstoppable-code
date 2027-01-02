import type {
  ChatCommand,
  ChatCommandRequest,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { isBoundedCanopyJsonValue } from '@canopy/protocol/canopy-core';

const SOURCE_OWNED_SEED_FIELDS: ReadonlySet<string> = new Set([
  'agentArtifactCarryByTurn',
  'agentUsage',
  'disabledGlobalPluginSelections',
  'inheritedPluginDefaultsVersion',
  'selectedRepoId',
  'turnDiffs',
]);

type ForkCommand = Extract<ChatCommand, { type: 'chat.fork_tab' }>;
type HarnessSwitchCommand = ForkCommand & {
  readonly destinationTab: PersistedChatTab;
};

export function isHarnessSwitchCommand(
  command: ChatCommand,
): command is HarnessSwitchCommand {
  return (
    command.type === 'chat.fork_tab' &&
    command.cloneMode === 'continuation' &&
    command.destinationTab?.forkedFrom?.continuedFromProvider !== undefined
  );
}

export function harnessSwitchSeed(
  destination: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const pending = destination.pendingSystemInstructions;
  const seed = Object.fromEntries(
    Object.entries(destination)
      .filter(
        ([field, value]) =>
          value !== undefined && !SOURCE_OWNED_SEED_FIELDS.has(field),
      )
      .map(([field, value]) => [field, structuredClone(value)]),
  );
  if (Array.isArray(pending))
    seed.pendingSystemInstructions = structuredClone(pending.slice(-1));
  return seed;
}

export const HARNESS_SWITCH_TOO_LARGE_MESSAGE =
  "This chat's handoff summary is too long to carry to another provider. Try continuing it again for a shorter one.";

export function harnessSwitchTooLarge(
  request: ChatCommandRequest,
  routes: (request: ChatCommandRequest) => boolean,
): boolean {
  const { command } = request;
  if (!isHarnessSwitchCommand(command)) return false;
  const { destinationTab } = command;
  if (isBoundedCanopyJsonValue(harnessSwitchSeed({ ...destinationTab })))
    return false;
  const { id, title, createdAt, forkedFrom } = destinationTab;
  return routes({
    ...request,
    command: {
      ...command,
      destinationTab: {
        id,
        title: title.slice(0, 1),
        createdAt,
        messages: [],
        forkedFrom,
      },
    },
  });
}
