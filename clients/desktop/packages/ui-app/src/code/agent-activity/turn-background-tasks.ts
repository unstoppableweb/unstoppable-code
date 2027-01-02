import type { BackgroundTaskKind } from '@canopy/protocol/background-tasks';

export interface TurnToolUseOwnership {
  readonly turnKey: string;
  readonly toolUseIds: ReadonlySet<string>;
}

const EMPTY_BY_TURN: Readonly<Record<string, readonly never[]>> = {};

function isTranscriptSubagentKind(kind: BackgroundTaskKind): boolean {
  return kind === 'agent' || kind === 'task';
}

export function groupBackgroundWorkByTurn<
  TTurn,
  TItem extends { readonly kind: BackgroundTaskKind },
>(
  turns: readonly TTurn[],
  items: readonly TItem[],
  resolveTurn: (turn: TTurn) => TurnToolUseOwnership | null,
  ownerToolUseId: (item: TItem) => string | null,
): Readonly<Record<string, readonly TItem[]>> {
  if (items.length === 0) return EMPTY_BY_TURN;
  const candidates = items.filter(
    (item) => !isTranscriptSubagentKind(item.kind),
  );
  if (candidates.length === 0) return EMPTY_BY_TURN;

  const byTurn: Record<string, readonly TItem[]> = {};
  for (const turn of turns) {
    const ownership = resolveTurn(turn);
    if (!ownership || ownership.toolUseIds.size === 0) continue;
    const owned = candidates.filter((item) => {
      const toolUseId = ownerToolUseId(item);
      return toolUseId !== null && ownership.toolUseIds.has(toolUseId);
    });
    if (owned.length > 0) byTurn[ownership.turnKey] = owned;
  }
  return Object.keys(byTurn).length === 0 ? EMPTY_BY_TURN : byTurn;
}
