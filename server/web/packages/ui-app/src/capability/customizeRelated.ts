import type { UnifiedPluginEntry } from '@canopy/ui-shared/lib/unified-plugin-entry';
import { customizePublisherText } from '@canopy/ui-shared/components';

export const CUSTOMIZE_RELATED_LIMIT = 5;

export interface CustomizeRelatedEntry {
  readonly entry: UnifiedPluginEntry;
  readonly reason: string;
}

export type CustomizeRelatedSubject = Pick<
  UnifiedPluginEntry,
  | 'id'
  | 'kind'
  | 'categories'
  | 'bundledBy'
  | 'installedEntryId'
  | 'marketplaceGroup'
  | 'integrationKey'
  | 'marketplaceSourceName'
> & { publisher?: string };

function fold(value: string): string {
  return value.trim().toLowerCase();
}

export function customizeRelatedEntries(
  subject: UnifiedPluginEntry | CustomizeRelatedSubject,
  entries: readonly UnifiedPluginEntry[],
  limit = CUSTOMIZE_RELATED_LIMIT,
): CustomizeRelatedEntry[] {
  const related: CustomizeRelatedEntry[] = [];
  const seen = new Set<string>([subject.id]);
  if (subject.installedEntryId) seen.add(subject.installedEntryId);
  const sameItem = (entry: UnifiedPluginEntry): boolean =>
    entry.installedEntryId === subject.id ||
    (subject.marketplaceGroup !== undefined &&
      entry.marketplaceGroup === subject.marketplaceGroup) ||
    (subject.integrationKey !== undefined &&
      entry.integrationKey === subject.integrationKey);
  const add = (
    entry: UnifiedPluginEntry,
    reason: string,
    contained = false,
  ): void => {
    if (related.length >= limit || seen.has(entry.id)) return;
    if (entry.pluginServerResult) return;
    if (
      entry.ref.type === 'plugin-skill' &&
      entry.bundledBy &&
      (entry.bundledBy.entryId === subject.id ||
        entry.bundledBy.entryId === subject.installedEntryId)
    )
      return;
    if (!contained && sameItem(entry)) return;
    seen.add(entry.id);
    related.push({ entry, reason });
  };
  const addWhere = (
    match: (entry: UnifiedPluginEntry) => boolean,
    reason: string,
    contained = false,
  ): void => {
    for (const entry of entries)
      if (match(entry)) add(entry, reason, contained);
  };

  addWhere(
    (entry) => entry.bundledBy?.entryId === subject.id,
    'Included in this plugin',
    true,
  );
  addWhere(
    (entry) => entry.id === subject.bundledBy?.entryId,
    subject.kind === 'skill'
      ? 'Includes this skill'
      : subject.kind === 'app'
        ? 'Includes this MCP server'
        : 'Includes this item',
    true,
  );
  const publisherOf = (entry: UnifiedPluginEntry): string | undefined => {
    const name = customizePublisherText(entry);
    return name ? fold(name) : undefined;
  };
  const publisher =
    'ref' in subject ? publisherOf(subject) : fold(subject.publisher ?? '');
  if (publisher)
    addWhere(
      (entry) => publisherOf(entry) === publisher,
      'From the same publisher',
    );
  for (const category of subject.categories)
    addWhere(
      (entry) =>
        entry.categories.some((other) => fold(other) === fold(category)),
      `Same category: ${category}`,
    );
  const marketplace = subject.marketplaceSourceName
    ? fold(subject.marketplaceSourceName)
    : undefined;
  if (marketplace)
    addWhere(
      (entry) =>
        entry.marketplaceSourceName !== undefined &&
        fold(entry.marketplaceSourceName) === marketplace,
      'From the same marketplace',
    );
  return related;
}
