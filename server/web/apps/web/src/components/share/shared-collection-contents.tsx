import { Stack } from '@canopy/ui-shared/primitives/Stack';
import type { JSX } from 'react';
import type {
  SharedCollectionDocument,
  SharedCollectionItem,
} from '@canopy/protocol/collections';
import type { PipelinePackageEnvironmentRequirement } from '@canopy/protocol/pipelines';
import {
  PIPELINE_PACKAGE_NO_CREDENTIALS_NOTE,
  PIPELINE_PACKAGE_SETUP_HEADING,
  pipelinePackageRequirementKindLabel,
} from '@canopy/ui-shared/lib/pipeline-package-display';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { Surface } from '@canopy/ui-shared/primitives/Surface';

/**
 * What a shared collection contains, for the public lander and the signed-in
 * Marketplace detail: its skills and plugins as named references, and what
 * the recipient has to set up. A collection's MCP servers travel only as
 * named requirements, so nothing here ever shows a server's configuration.
 */

interface CollectionRow {
  kind: 'skill' | 'plugin';
  key: string;
  name: string;
  source: string;
  required: boolean;
}

function sourceLabel(
  source:
    | { type: 'builtin' }
    | { type: 'github'; repo: string }
    | { type: 'codex-builtin' },
): string {
  if (source.type === 'github') return source.repo;
  return source.type === 'codex-builtin' ? 'Codex' : 'Built-in';
}

function collectionRow(
  item: SharedCollectionItem,
  index: number,
): CollectionRow {
  const required = item.required === true;
  if (item.type === 'custom_skill') {
    return {
      kind: 'skill',
      key: `custom:${item.skillId}:${String(index)}`,
      name: item.skill_name,
      source: 'Included with this collection',
      required,
    };
  }
  if (item.type === 'skill') {
    return {
      kind: 'skill',
      key: `skill:${item.skill_name}:${String(index)}`,
      name: item.skill_name,
      source: sourceLabel(item.source),
      required,
    };
  }
  return {
    kind: 'plugin',
    key: `plugin:${item.plugin_name}:${String(index)}`,
    name: item.plugin_name,
    source: sourceLabel(item.marketplace),
    required,
  };
}

function CollectionGroup({
  kind,
  label,
  rows,
}: {
  kind: 'skill' | 'plugin';
  label: string;
  rows: readonly CollectionRow[];
}): JSX.Element | null {
  if (rows.length === 0) return null;
  return (
    <Stack
      as="section"
      gap="inline"
      data-testid={`shared-collection-group-${kind}`}
    >
      <Heading level={2} variant="label">
        {`${label} (${String(rows.length)})`}
      </Heading>
      <Surface variant="sunken" corner="8" className="overflow-hidden">
        <ul className="divide-y">
          {rows.map((row) => (
            <li
              key={row.key}
              data-testid="shared-collection-member"
              className="flex items-center gap-3 px-3 py-2"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-s font-medium fg-primary">
                  {row.name}
                </span>
                <span className="block truncate text-xs fg-secondary">
                  {row.source}
                </span>
              </span>
              {row.required && (
                <span className="shrink-0 text-xs fg-secondary">Required</span>
              )}
            </li>
          ))}
        </ul>
      </Surface>
    </Stack>
  );
}

export interface SharedCollectionContentsProps {
  collection: Pick<SharedCollectionDocument, 'items'>;
  /**
   * What the recipient sets up, from the share's dependency package. A
   * collection's MCP servers are listed here by name and nowhere else.
   */
  requirements?: readonly PipelinePackageEnvironmentRequirement[];
}

export function SharedCollectionContents({
  collection,
  requirements = [],
}: SharedCollectionContentsProps): JSX.Element {
  const rows = collection.items.map(collectionRow);
  const skills = rows.filter((row) => row.kind === 'skill');
  const plugins = rows.filter((row) => row.kind === 'plugin');
  return (
    <div
      className="flex flex-col gap-6"
      data-testid="shared-collection-contents"
    >
      {rows.length === 0 && (
        <p className="text-s fg-secondary">This collection is empty.</p>
      )}
      <CollectionGroup kind="skill" label="Skills" rows={skills} />
      <CollectionGroup kind="plugin" label="Plugins" rows={plugins} />
      {requirements.length > 0 && (
        <Stack
          as="section"
          gap="inline"
          data-testid="shared-collection-requirements"
        >
          <Heading level={2} variant="label">
            {PIPELINE_PACKAGE_SETUP_HEADING}
          </Heading>
          <Surface variant="sunken" corner="8" className="overflow-hidden">
            <ul className="divide-y">
              {requirements.map((requirement) => (
                <li
                  key={requirement.id}
                  data-testid="shared-collection-requirement"
                  className="flex items-center gap-3 px-3 py-2"
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-s font-medium fg-primary">
                      {requirement.displayName}
                    </span>
                    <span className="block text-xs fg-secondary">
                      {`${pipelinePackageRequirementKindLabel(requirement.kind)} · ${requirement.setupHint}`}
                    </span>
                  </span>
                  {requirement.required && (
                    <span className="shrink-0 text-xs fg-secondary">
                      Required
                    </span>
                  )}
                </li>
              ))}
            </ul>
          </Surface>
          <p className="text-xs fg-secondary">
            {PIPELINE_PACKAGE_NO_CREDENTIALS_NOTE}
          </p>
        </Stack>
      )}
    </div>
  );
}
