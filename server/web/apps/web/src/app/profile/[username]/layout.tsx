import type { JSX, ReactNode } from 'react';
import { WebSettingsHostProvider } from '@/components/settings-host/WebSettingsHostProvider';

/**
 * This public page renders shared settings UI, which reads the web settings
 * host. The root layout does not mount it, so public routes without
 * settings UI stay off its first load.
 */
export default function SettingsHostLayout({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return <WebSettingsHostProvider>{children}</WebSettingsHostProvider>;
}
