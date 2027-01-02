import type { JSX, ReactNode } from 'react';
import {
  McpServerLogo as SharedMcpServerLogo,
  type McpServerLogoProps as SharedMcpServerLogoProps,
} from '@canopy/ui-shared/components';
import { useSafeRemoteImageUrl } from '@/lib/remote-image';
import { BrandLogo } from '@/components/BrandLogo';

export type McpServerLogoProps = Omit<
  SharedMcpServerLogoProps,
  'useRemoteLogo' | 'renderBrandMark'
>;

export function McpServerLogo(props: McpServerLogoProps): JSX.Element {
  return (
    <SharedMcpServerLogo
      {...props}
      useRemoteLogo={useSafeRemoteImageUrl}
      renderBrandMark={(size): ReactNode => (
        <BrandLogo size={size} aria-hidden data-testid={props.fallbackTestId} />
      )}
    />
  );
}
