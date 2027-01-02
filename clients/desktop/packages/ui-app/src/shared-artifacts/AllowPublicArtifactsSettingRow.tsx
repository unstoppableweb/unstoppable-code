'use client';

import type { JSX } from 'react';
import { SettingsRowsRow, ToggleSwitch } from '@canopy/ui-shared/components';
import { SHARED_ARTIFACT_COPY } from './shared-artifact-copy';

export function AllowPublicArtifactsSettingRow({
  checked,
  busy,
  onChange,
}: {
  readonly checked: boolean;
  readonly busy: boolean;
  readonly onChange: (next: boolean) => void;
}): JSX.Element {
  return (
    <SettingsRowsRow
      label={SHARED_ARTIFACT_COPY.allowPublicTitle}
      description={SHARED_ARTIFACT_COPY.allowPublicDescription}
      control={
        <ToggleSwitch
          label={SHARED_ARTIFACT_COPY.allowPublicTitle}
          checked={checked}
          busy={busy}
          disabled={busy}
          dataTestId="allow-public-artifacts-switch"
          onChange={onChange}
        />
      }
    />
  );
}
