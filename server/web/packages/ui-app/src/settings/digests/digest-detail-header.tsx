import type { JSX } from 'react';
import { SettingsLink } from '../host';
import {
  DigestShareControls,
  type DigestShareControlsProps,
} from './digest-share-controls';

export interface DigestDetailHeaderProps {
  backHref: string;
  share: DigestShareControlsProps | null;
}

export function DigestDetailHeader({
  backHref,
  share,
}: DigestDetailHeaderProps): JSX.Element {
  return (
    <div
      className="flex items-center justify-between gap-4"
      data-testid="digest-detail-header"
    >
      <SettingsLink
        href={backHref}
        className="text-s font-medium fg-accent hover:underline"
      >
        ← All digests
      </SettingsLink>
      {share !== null && <DigestShareControls {...share} />}
    </div>
  );
}
