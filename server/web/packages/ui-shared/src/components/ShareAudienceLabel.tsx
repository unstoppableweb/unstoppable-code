import type { JSX } from 'react';
import { Users } from '../icons/AppIcons';
import {
  type SelectableShareAudience,
  shareAudienceLabelText,
} from '../lib/share-audience-label';

export { shareAudienceLabelText } from '../lib/share-audience-label';

export interface ShareAudienceLabelProps {
  audience: SelectableShareAudience;
  teamName?: string | null;
  personal?: boolean;
  className?: string;
  dataTestId?: string;
  teamIcon?: boolean;
}

export function ShareAudienceLabel({
  audience,
  teamName,
  personal,
  className,
  dataTestId,
  teamIcon = false,
}: ShareAudienceLabelProps): JSX.Element {
  const name = teamName?.trim();
  const iconTeam = teamIcon && audience === 'team' && Boolean(name);
  return (
    <span
      data-testid={dataTestId}
      data-share-audience={audience}
      className={`shrink-0 whitespace-nowrap text-xs fg-tertiary${
        iconTeam ? ' inline-flex items-center gap-1' : ''
      }${className ? ` ${className}` : ''}`}
    >
      {iconTeam ? (
        <>
          <Users size={12} aria-hidden="true" className="shrink-0" />
          <span className="sr-only">{`${shareAudienceLabelText(audience)}: `}</span>
          {name}
        </>
      ) : (
        shareAudienceLabelText(audience, teamName, personal)
      )}
    </span>
  );
}
