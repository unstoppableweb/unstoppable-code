import type { ApprovalMode } from '@canopy/desktop-shared/types';
import type { BotTurnOrigins } from '@canopy/protocol/canopy-core';

export interface StatedTurnChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

interface StatedTurn {
  readonly mode: ApprovalMode;
  readonly origins?: BotTurnOrigins;
  readonly byPerson?: true;
}

const statedByChat = new Map<string, Set<StatedTurn>>();

const keyOf = ({ projectId, worktreeId, chatId }: StatedTurnChat): string =>
  JSON.stringify([projectId, worktreeId, chatId]);

export function holdStatedDaemonTurn(
  chat: StatedTurnChat,
  mode: ApprovalMode,
  origins?: BotTurnOrigins,
  startedBy?: 'person' | 'other',
): () => void {
  const key = keyOf(chat);
  const held = statedByChat.get(key) ?? new Set<StatedTurn>();
  const own: StatedTurn = {
    mode,
    ...(origins && { origins }),
    ...(startedBy === 'person' && { byPerson: true }),
  };
  held.add(own);
  statedByChat.set(key, held);
  return () => {
    held.delete(own);
    if (held.size === 0 && statedByChat.get(key) === held)
      statedByChat.delete(key);
  };
}

export function statedTurnApprovalModes(
  chat: StatedTurnChat,
): readonly ApprovalMode[] {
  return [...(statedByChat.get(keyOf(chat)) ?? [])].map(({ mode }) => mode);
}

export function hasStatedDaemonTurn(chat: StatedTurnChat): boolean {
  return statedByChat.has(keyOf(chat));
}

export function daemonStatesNoBots(chat: StatedTurnChat): boolean {
  const held = statedByChat.get(keyOf(chat));
  return (
    held !== undefined &&
    [...held].every(({ origins }) => origins === undefined)
  );
}

export function daemonStatesPersonsTurn(chat: StatedTurnChat): boolean {
  const held = statedByChat.get(keyOf(chat));
  return (
    held !== undefined &&
    [...held].every(
      ({ origins, byPerson }) => origins === undefined && byPerson === true,
    )
  );
}

export function daemonStatedOrigins(
  chat: StatedTurnChat,
): BotTurnOrigins | undefined {
  const stated = [...(statedByChat.get(keyOf(chat)) ?? [])].flatMap(
    ({ origins }) => (origins ? [origins] : []),
  );
  if (stated.length === 0) return undefined;
  const floors = stated.filter((each) => each.kind === 'floor');
  if (floors.length > 0)
    return floors.find(({ egress }) => egress === 'held') ?? { kind: 'floor' };
  return {
    kind: 'set',
    origins: [
      ...new Set(
        stated.flatMap((each) => (each.kind === 'set' ? each.origins : [])),
      ),
    ],
  };
}
