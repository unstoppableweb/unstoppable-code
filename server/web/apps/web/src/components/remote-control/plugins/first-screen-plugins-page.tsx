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

/**
 * The Marketplace with its first-screen data (CAN-3751): the inventory,
 * catalogs and cloud lists the server read for it. The page renders once:
 * while the reads are on their way only its lists wait for them, so the
 * search and anything typed into it stay as they arrive.
 */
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
