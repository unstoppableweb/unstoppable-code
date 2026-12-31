import { z } from 'zod';

export const SKIPPED_PICK_KINDS = [
  'skill',
  'plugin',
  'collection',
  'mcp-server',
] as const;
export type SkippedPickKind = (typeof SKIPPED_PICK_KINDS)[number];

export const SKIPPED_PICK_PLACES = [
  'chat',
  'project',
  'global',
  'bot',
  'workflow-assistant',
] as const;
export type SkippedPickPlace = (typeof SKIPPED_PICK_PLACES)[number];

export const SKIPPED_PICKS_MAX = 50;
export const SKIPPED_PICK_SOURCES_MAX = 16;
export const SKIPPED_PICK_NAME_MAX = 200;
export const SKIPPED_PICK_REASON_MAX = 1_024;

const name = z.string().min(1).max(SKIPPED_PICK_NAME_MAX);

export const SkippedPickSourceSchema = z.strictObject({
  place: z.enum(SKIPPED_PICK_PLACES),
  collection: z
    .strictObject({ id: z.string().min(1).max(512), name: name.optional() })
    .optional(),
});
export type SkippedPickSource = z.output<typeof SkippedPickSourceSchema>;

export const SkippedPickNoticeSchema = z.strictObject({
  kind: z.enum(SKIPPED_PICK_KINDS),
  name: name.optional(),
  from: z.array(SkippedPickSourceSchema).min(1).max(SKIPPED_PICK_SOURCES_MAX),
});
export type SkippedPickNotice = z.output<typeof SkippedPickNoticeSchema>;

export const SkippedPickSchema = SkippedPickNoticeSchema.extend({
  key: z.string().min(1).max(8_192),
  reason: z.string().min(1).max(SKIPPED_PICK_REASON_MAX),
});
export type SkippedPick = z.output<typeof SkippedPickSchema>;

export const isOwnPick = ({ from }: SkippedPickNotice): boolean =>
  from.some(({ place }) => place === 'chat' || place === 'bot');

export const withoutPickNames = (
  picks: readonly SkippedPickNotice[],
): SkippedPickNotice[] =>
  picks.map(({ kind, from }) => ({
    kind,
    from: from.map(({ place, collection }) => ({
      place,
      ...(collection && { collection: { id: collection.id } }),
    })),
  }));

const KIND_NAMES: Readonly<Record<SkippedPickKind, string>> = {
  skill: 'Skill',
  plugin: 'Plugin',
  collection: 'Collection',
  'mcp-server': 'MCP server',
};

const NAMELESS: Readonly<Record<SkippedPickKind, string>> = {
  skill: 'A deleted skill',
  plugin: 'A deleted plugin',
  collection: 'A deleted collection',
  'mcp-server': 'A deleted MCP server',
};

const PLACE_NAMES: Readonly<Record<SkippedPickPlace, string>> = {
  chat: 'this chat',
  project: 'Project defaults',
  global: 'Global defaults',
  bot: "this Bot's settings",
  'workflow-assistant': 'the workflow assistant',
};

function placeText({ place, collection }: SkippedPickSource): string {
  if (!collection) return PLACE_NAMES[place];
  const shown = collection.name ? ` "${collection.name}"` : '';
  return `the collection${shown} in ${PLACE_NAMES[place]}`;
}

function andList(parts: readonly string[]): string {
  const last = parts[parts.length - 1] ?? '';
  return parts.length < 2
    ? last
    : `${parts.slice(0, -1).join(', ')} and ${last}`;
}

const placesText = ({ from }: SkippedPickNotice): string =>
  andList(Array.from(new Set(from.map(placeText))));

function skippedPickText(pick: SkippedPickNotice): string {
  const { kind, name: shown } = pick;
  const item = shown ? `${KIND_NAMES[kind]} "${shown}"` : NAMELESS[kind];
  return `${item}, selected in ${placesText(pick)}`;
}

const goneItems = ({ length }: readonly SkippedPickNotice[]): string =>
  length === 1 ? 'an item that no longer exists' : 'items that no longer exist';

const stopNotice = ({ length }: readonly SkippedPickNotice[]): string =>
  `Remove ${length === 1 ? 'it' : 'them'} there to stop this notice.`;

export function skippedPicksText(
  picks: readonly SkippedPickNotice[],
): string | undefined {
  if (picks.length === 0) return undefined;
  const lines = picks.map((pick) => `- ${skippedPickText(pick)}`);
  return `This message ran without ${goneItems(picks)}:\n${lines.join('\n')}\n\n${stopNotice(picks)}`;
}

const SHORT_KIND_NAMES: Readonly<Record<SkippedPickKind, string>> = {
  skill: 'skill',
  plugin: 'plugin',
  collection: 'collection',
  'mcp-server': 'MCP server',
};

export function skippedPicksLine(picks: readonly SkippedPickNotice[]): string {
  const items = picks.map(
    (pick) =>
      `${SHORT_KIND_NAMES[pick.kind]}${pick.name ? ` "${pick.name}"` : ''} (${placesText(pick)})`,
  );
  const count =
    picks.length === 1
      ? 'a deleted item'
      : `${String(picks.length)} deleted items`;
  return `Skipped ${count}: ${items.join(', ')}. ${stopNotice(picks)}`;
}
