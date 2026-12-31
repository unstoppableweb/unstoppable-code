import type { JSX } from 'react';
import { AgentIcon } from './AgentIcon';
import type { AppIconProps } from './AppIcons';

export interface SubagentIconProps {
  readonly size?: AppIconProps['size'];
  readonly className?: string;
}

export function SubagentIcon({
  size = 'sm',
  className,
}: SubagentIconProps): JSX.Element {
  return <AgentIcon size={size} aria-hidden className={className} />;
}
