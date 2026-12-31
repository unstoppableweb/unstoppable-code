'use client';

import { useMemo, type ComponentType, type JSX, type ReactNode } from 'react';
import type { McpServerLogoProps } from '@canopy/ui-shared';
import {
  ComponentSection,
  CustomizeEntryLogo,
  RelatedItemsSection,
  customizePublisherReplayClass,
  customizePublisherText,
} from '@canopy/ui-shared/components';
import type { UnifiedPluginEntry } from '@canopy/ui-shared/lib/unified-plugin-entry';
import {
  customizeRelatedEntries,
  type CustomizeRelatedSubject,
} from './customizeRelated';
import { customizeDiscoveryIdentity } from './customizeCopyIdentity';

const AUTHORED_KINDS: ReadonlySet<UnifiedPluginEntry['kind']> = new Set([
  'pipeline',
  'automation',
  'collection',
  'agent',
]);

export function CustomizeRelatedSection({
  subject,
  entries,
  onOpenEntry,
  loading = false,
  failure,
  McpServerLogoComponent,
}: {
  McpServerLogoComponent?: ComponentType<McpServerLogoProps>;
  subject: UnifiedPluginEntry | CustomizeRelatedSubject;
  entries: readonly UnifiedPluginEntry[];
  onOpenEntry: (entry: UnifiedPluginEntry) => void;
  loading?: boolean;
  failure?: ReactNode;
}): JSX.Element {
  const related = useMemo(
    () =>
      customizeRelatedEntries(
        'ref' in subject ? customizeDiscoveryIdentity(subject) : subject,
        entries.map(customizeDiscoveryIdentity),
      ),
    [subject, entries],
  );
  const list = (
    <RelatedItemsSection
      title="Related"
      presentation="list"
      emptyLabel="Nothing related yet."
      loading={loading}
      testId="customize-related-section"
      footer={failure}
      items={related.map(({ entry, reason }) => ({
        key: entry.id,
        title: entry.name,
        ...(customizePublisherText(entry)
          ? {
              subtitle: customizePublisherText(entry),
              subtitleReplayClass: customizePublisherReplayClass(entry),
            }
          : {}),
        reasonInline: true,
        ...(entry.typeLabel ? { badge: entry.typeLabel } : {}),
        kind: entry.kind,
        reason,
        privateTitle: AUTHORED_KINDS.has(entry.kind),
        logo: (
          <CustomizeEntryLogo
            entry={entry}
            size={28}
            {...(McpServerLogoComponent ? { McpServerLogoComponent } : {})}
          />
        ),
        onOpen: (): void => onOpenEntry(entry),
      }))}
    />
  );
  if (!failure || related.length > 0) return list;
  return (
    <div data-testid="customize-related-section">
      <ComponentSection title="Related">{failure}</ComponentSection>
    </div>
  );
}
