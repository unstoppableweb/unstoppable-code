import { Stack } from '@canopy/ui-shared/primitives/Stack';
import type { JSX } from 'react';
import {
  Bot,
  CalendarClock,
  LayoutTemplate,
  Library,
  Plug,
  Puzzle,
  Workflow,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { PublicProfileReusableSharedItem } from '@canopy/protocol/profile';
import { WORKFLOW_ITEM_LABEL } from '@canopy/ui-shared/lib/workflow-labels';
import { MODEL_PRESET_LABEL } from '@canopy/ui-shared/lib/model-preset-labels';
import { WORKSPACE_TEMPLATE_SHARE_LABEL } from '@canopy/protocol/workspace-templates';
import { markdownDescriptionToPlainText } from '@canopy/ui-shared/lib/markdown-plain-text';
import { Surface } from '@canopy/ui-shared/primitives/Surface';

function metaForKind(kind: PublicProfileReusableSharedItem['kind']): {
  Icon: LucideIcon;
  label: string;
} {
  // A future shared kind is added here as one new case.
  switch (kind) {
    case 'skill':
      return { Icon: Puzzle, label: 'Skill' };
    case 'pipeline':
      return { Icon: Workflow, label: WORKFLOW_ITEM_LABEL };
    case 'automation':
      return { Icon: CalendarClock, label: WORKFLOW_ITEM_LABEL };
    case 'agent':
      return { Icon: Bot, label: MODEL_PRESET_LABEL };
    case 'collection':
      return { Icon: Library, label: 'Collection' };
    case 'plugin':
      return { Icon: Plug, label: 'Plugin' };
    case 'project-template':
      return { Icon: LayoutTemplate, label: WORKSPACE_TEMPLATE_SHARE_LABEL };
  }
}

function SharedItem({
  item,
}: {
  item: PublicProfileReusableSharedItem;
}): JSX.Element {
  const meta = metaForKind(item.kind);
  const description = markdownDescriptionToPlainText(item.description);

  return (
    <a
      href={item.sharePath}
      className="block"
      data-testid={`shared-item-${item.kind}`}
    >
      <Surface
        variant="base"
        corner="16"
        padding="default"
        interactive
        gap="inline"
      >
        <div className="flex items-center gap-2 text-xs font-medium fg-secondary">
          <meta.Icon size={14} aria-hidden="true" />
          {meta.label}
        </div>
        <p className="font-medium fg-primary">{item.name}</p>
        {description && (
          <p className="line-clamp-3 text-s fg-secondary">{description}</p>
        )}
      </Surface>
    </a>
  );
}

/**
 * Everything the profile owner shares publicly: skills, pipelines,
 * automations, agents, collections, plugins and project templates. Hidden
 * when the owner shares nothing.
 */
export function PublicSharedItems({
  items,
}: {
  items: readonly PublicProfileReusableSharedItem[];
}): JSX.Element | null {
  if (items.length === 0) {
    return null;
  }

  return (
    <Stack as="section" gap="group" data-testid="public-profile-shared">
      <h2 className="text-m font-semibold fg-primary">Shared</h2>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((item) => (
          <SharedItem key={`${item.kind}:${item.sharePath}`} item={item} />
        ))}
      </div>
    </Stack>
  );
}
