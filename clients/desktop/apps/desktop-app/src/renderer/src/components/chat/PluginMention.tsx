import { memo, useMemo, type JSX, type ReactNode } from 'react';
import { InlineMention } from '@canopy/ui-shared';
import {
  PREVIEW_CARD_SURFACE,
  ReferenceHoverCard,
  HoverCard,
  type InlineMentionIcon,
} from '@canopy/ui-shared/components';
import { PluginsIcon } from '@canopy/ui-shared/icons';
import type { PluginMentionTarget } from '@/lib/pluginMentionIndex';
import { usePluginMentionDetails } from '@/hooks/usePluginMentionDetails';
import { McpServerLogo } from '@/components/shared/McpServerLogo';

interface PluginMentionProps {
  target: PluginMentionTarget;
  children: ReactNode;
}

function chipInsideTrigger(trigger: HTMLElement): Element | null {
  return trigger.firstElementChild;
}

function pluginGlyph(logoUrl: string | undefined): InlineMentionIcon {
  if (!logoUrl) return PluginsIcon;
  return function PluginLogoGlyph({ className }): JSX.Element {
    return (
      <span
        className={`inline-flex items-center justify-center ${className ?? ''}`}
      >
        <McpServerLogo
          logoUrl={logoUrl}
          size={14}
          shape="squircle"
          fit="contain"
          chrome="transparent"
        />
      </span>
    );
  };
}

export const PluginMention = memo(function PluginMention({
  target,
  children,
}: PluginMentionProps): JSX.Element {
  const details = usePluginMentionDetails(
    target.marketplaceId,
    target.pluginName,
  );
  const logoUrl = details?.logoUrl;
  const icon = useMemo(() => pluginGlyph(logoUrl), [logoUrl]);
  return (
    <HoverCard
      content={
        <ReferenceHoverCard
          testId="plugin-mention-card"
          replayBlock={false}
          icon={icon}
          lead={target.label}
          trailing="Plugin"
          title={details?.description}
        />
      }
      {...PREVIEW_CARD_SURFACE}
      triggerDisplay="contents"
      getPlacementAnchor={chipInsideTrigger}
    >
      <InlineMention
        icon={icon}
        data-testid="plugin-mention"
        data-plugin-name={target.pluginName}
      >
        {children}
      </InlineMention>
    </HoverCard>
  );
});
