import type { JSX, ReactNode } from 'react';
import { WebSettingsHostProvider } from '@/components/settings-host/WebSettingsHostProvider';

export default function SettingsHostLayout({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return <WebSettingsHostProvider>{children}</WebSettingsHostProvider>;
}
