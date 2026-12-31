import type { JSX, SVGProps } from 'react';
import { JiraIcon, LabelIcon, LinearIcon, type AppIconProps } from './AppIcons';
import { JiraLogo } from './JiraLogo';
import { LabelIcon as LabelGlyph } from './LabelIcon';
import { LinearLogo } from './LinearLogo';

export type IssueTrackerIconProps = AppIconProps & {
  readonly providerId: string;
};

export function IssueTrackerIcon({
  providerId,
  ...props
}: IssueTrackerIconProps): JSX.Element {
  switch (providerId) {
    case 'linear':
      return <LinearIcon {...props} />;
    case 'jira':
      return <JiraIcon {...props} />;
    default:
      return <LabelIcon {...props} />;
  }
}

export type IssueTrackerLogoProps = SVGProps<SVGSVGElement> & {
  readonly providerId: string;
};

export function IssueTrackerLogo({
  providerId,
  className,
  ...props
}: IssueTrackerLogoProps): JSX.Element {
  switch (providerId) {
    case 'linear':
      return <LinearLogo className={className} {...props} />;
    case 'jira':
      return <JiraLogo className={className} {...props} />;
    default:
      return <LabelGlyph className={className} {...props} />;
  }
}
