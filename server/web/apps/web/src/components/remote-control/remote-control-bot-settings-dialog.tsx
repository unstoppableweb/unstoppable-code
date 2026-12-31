'use client';
import type { JSX } from 'react';
import {
  ReadOnlyBotSettingsDialog,
  type ReadOnlyBotSettingsDialogProps,
} from '@canopy/ui-app/bots';

export function RemoteControlBotSettingsDialog(
  props: ReadOnlyBotSettingsDialogProps,
): JSX.Element {
  return <ReadOnlyBotSettingsDialog {...props} />;
}
