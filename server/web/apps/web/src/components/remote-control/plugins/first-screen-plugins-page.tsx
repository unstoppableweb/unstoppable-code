'use client';

import type { JSX } from 'react';
import { FirstScreenProvider } from '@/components/first-screen/first-screen';
import type { FirstScreenSource } from '@/lib/first-screen/first-screen-payload';
import {
  RemoteControlPluginsPage,
  type RemoteControlPluginsPageProps,
} from './remote-control-plugins-page';

interface FirstScreenPluginsPageProps extends RemoteControlPluginsPageProps {
  readonly firstScreen: FirstScreenSource;
  readonly account: {
    readonly accountKey: string;
    readonly authGeneration: string;
  };
}

export function FirstScreenPluginsPage({
  firstScreen,
  account,
  ...props
}: FirstScreenPluginsPageProps): JSX.Element {
  return (
    <FirstScreenProvider payload={firstScreen} account={account}>
      <RemoteControlPluginsPage {...props} />
    </FirstScreenProvider>
  );
}
