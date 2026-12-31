import { ControlButton } from '@canopy/ui-shared/components';
import { memo, useRef, useState, type JSX, type ReactNode } from 'react';
import { getDocument } from '@canopy/ui-shared/panels';
import {
  INLINE_CHIP_ICON_CLASS,
  PREVIEW_CARD_SURFACE,
  ReferenceHoverCard,
  HoverCard,
} from '@canopy/ui-shared/components';
import { SkillIcon } from '@canopy/ui-shared/icons/AppIcons';
import type { InvocableInventoryEntry } from '@canopy/desktop-shared/types';
import type { InvocableMentionTarget } from '@/lib/invocableMentionIndex';
import { useInvocableMentionContent } from '@/hooks/useInvocableMentionContent';
import { InvocableDetailsModal } from './InvocableDetailsModal';

const DESCRIPTION_LIMIT = 200;

const KIND_LABEL: Partial<Record<InvocableInventoryEntry['kind'], string>> = {
  plugin_command: 'Command',
  inherited_command: 'Command',
};

function chipInsideTrigger(trigger: HTMLElement): Element | null {
  return trigger.firstElementChild;
}

function truncateDescription(description: string): string {
  const normalized = description.trim().replace(/\s+/g, ' ');
  if (normalized.length <= DESCRIPTION_LIMIT) return normalized;
  return `${normalized.slice(0, DESCRIPTION_LIMIT).trimEnd()}...`;
}

interface InvocableMentionProps {
  target: InvocableMentionTarget;
  children: ReactNode;
}

export const InvocableMention = memo(function InvocableMention({
  target,
  children,
}: InvocableMentionProps): JSX.Element {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const { content, loading } = useInvocableMentionContent(target, detailsOpen);

  const description = truncateDescription(
    content?.description || target.entry.description,
  );

  return (
    <>
      <HoverCard
        content={
          <ReferenceHoverCard
            testId="invocable-mention-card"
            replayBlock={false}
            icon={SkillIcon}
            lead={target.label}
            trailing={KIND_LABEL[target.entry.kind] ?? 'Skill'}
            title={description || undefined}
          />
        }
        {...PREVIEW_CARD_SURFACE}
        triggerDisplay="contents"
        getPlacementAnchor={chipInsideTrigger}
      >
        <ControlButton
          ref={triggerRef}
          type="button"
          presentation="inline-mention"
          aria-label={`Open ${target.label} details`}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setDetailsOpen(true);
          }}
        >
          <SkillIcon
            aria-hidden="true"
            className={INLINE_CHIP_ICON_CLASS}
            exactSize
          />
          {children}
        </ControlButton>
      </HoverCard>

      {detailsOpen && typeof document !== 'undefined' ? (
        <InvocableDetailsModal
          target={target}
          content={content}
          loading={loading}
          ownerDocument={getDocument(triggerRef.current)}
          onClose={() => setDetailsOpen(false)}
        />
      ) : null}
    </>
  );
});
