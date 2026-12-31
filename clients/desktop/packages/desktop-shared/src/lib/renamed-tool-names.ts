import { BRAND } from '@canopy/brand/current';

type Rename = readonly [before: string, now: string];

const DISPLAY_NAME_RENAMES: readonly Rename[] = [
  ['AddLedgerEntry', 'AddFeedEntry'],
  ['SearchLedgerEntries', 'SearchFeedEntries'],
  ['UpdateLedgerEntry', 'UpdateFeedEntry'],
  ['SetAutoArchive', 'SetChatAutoArchive'],
];

const CODEX_NAME_RENAMES: readonly Rename[] = [
  ['add_ledger_entry', 'add_feed_entry'],
  ['search_ledger_entries', 'search_feed_entries'],
  ['update_ledger_entry', 'update_feed_entry'],
  ['set_auto_archive', 'set_chat_auto_archive'],
];

const RENAMED_ENDINGS: readonly string[] = [
  ...DISPLAY_NAME_RENAMES,
  ...CODEX_NAME_RENAMES,
].flat();

function buildCurrentNameByNameBeforeRename(): ReadonlyMap<string, string> {
  const namespace = BRAND.tools.namespace;
  const renames = new Map<string, string>();
  for (const server of [namespace, `${namespace}_app_advisor`]) {
    for (const [before, now] of DISPLAY_NAME_RENAMES) {
      renames.set(`mcp__${server}__${before}`, `mcp__${server}__${now}`);
      renames.set(`${server}: ${before}`, `${server}: ${now}`);
    }
    for (const [before, now] of CODEX_NAME_RENAMES) {
      renames.set(`${server}_${before}`, `${server}_${now}`);
    }
  }
  return renames;
}

let currentNameByNameBeforeRename: ReadonlyMap<string, string> | undefined;

export function currentNameOfRenamedTool(toolName: string): string {
  if (!RENAMED_ENDINGS.some((ending) => toolName.endsWith(ending))) {
    return toolName;
  }
  currentNameByNameBeforeRename ??= buildCurrentNameByNameBeforeRename();
  return currentNameByNameBeforeRename.get(toolName) ?? toolName;
}
