'use client';

import type { JSX } from 'react';
import {
  selectSettingsPageAwaitsRead,
  useOptionalSettingsStore,
} from '@canopy/app-state/settings';
import type { SettingsPageProps } from '../pages/page-props';
import { PublicProfileSection } from './public-profile-section';

/**
 * `/account/profile`: whether a public page exists (Publish profile and its
 * username), its content (Edit profile, in place) and what it shows, with
 * the Personal projects switch beside the stat switches. The routing
 * estimate moved to Billing: it spends AI Credits.
 */
export function PublicProfilePage({
  route,
  page,
}: SettingsPageProps<'account.profile'>): JSX.Element {
  // A host with a settings store can paint this page from what an earlier
  // Settings session read, before its own read answers. A host without one
  // (web) always passes data it just loaded.
  const awaitingRead =
    useOptionalSettingsStore((state) =>
      selectSettingsPageAwaitsRead(state, route),
    ) ?? false;
  return (
    <PublicProfileSection
      initialSettings={page.data.initialSettings}
      displayName={page.data.displayName}
      avatarUrl={page.data.avatarUrl}
      awaitingRead={awaitingRead}
    />
  );
}
