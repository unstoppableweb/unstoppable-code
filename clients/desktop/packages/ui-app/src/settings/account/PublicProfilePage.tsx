'use client';

import type { JSX } from 'react';
import {
  selectSettingsPageAwaitsRead,
  useOptionalSettingsStore,
} from '@canopy/app-state/settings';
import type { SettingsPageProps } from '../pages/page-props';
import { PublicProfileSection } from './public-profile-section';

export function PublicProfilePage({
  route,
  page,
}: SettingsPageProps<'account.profile'>): JSX.Element {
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
