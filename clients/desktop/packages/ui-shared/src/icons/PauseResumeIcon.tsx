import type { JSX } from 'react';
import {
  PauseIcon,
  PlayIcon,
  type AppIconProps,
  type IconSize,
} from './AppIcons';

export interface PauseResumeIconProps extends AppIconProps {
  paused: boolean;
  size?: IconSize;
}

export function PauseResumeIcon({
  paused,
  size = 'sm',
  ...rest
}: PauseResumeIconProps): JSX.Element {
  const Icon = paused ? PlayIcon : PauseIcon;
  return <Icon size={size} {...rest} />;
}
