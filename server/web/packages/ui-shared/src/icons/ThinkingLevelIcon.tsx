import type { JSX } from 'react';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import { ThinkingIcon } from './AppIcons';

interface ThinkingLevelIconProps {
  value: ThinkingLevel | undefined;
}

const THINKING_LEVEL_ICONS: Readonly<Record<ThinkingLevel, JSX.Element>> = {
  off: <ThinkingIcon size="sm" className="shrink-0 fg-secondary" />,
  low: <ThinkingIcon size="sm" className="shrink-0 fg-secondary" active />,
  medium: <ThinkingIcon size="sm" className="shrink-0 fg-success" active />,
  high: <ThinkingIcon size="sm" className="shrink-0 fg-blue" active />,
  xhigh: <ThinkingIcon size="sm" className="shrink-0 fg-warning" active />,
  max: <ThinkingIcon size="sm" className="shrink-0 fg-destructive" active />,
  ultra: <ThinkingIcon size="sm" className="shrink-0 fg-purple" active />,
  persistent: <ThinkingIcon size="sm" className="shrink-0 fg-special" active />,
};

const DEFAULT_THINKING_ICON = (
  <ThinkingIcon size="sm" className="shrink-0 fg-secondary" />
);

export function ThinkingLevelIcon({
  value,
}: ThinkingLevelIconProps): JSX.Element {
  return value === undefined
    ? DEFAULT_THINKING_ICON
    : THINKING_LEVEL_ICONS[value];
}
