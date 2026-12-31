'use client';

import type { JSX, ReactNode } from 'react';
import {
  Button,
  SettingsRowsRow,
  TextInput,
} from '@canopy/ui-shared/components';
import { SETTINGS_CARD_ROW_CLASS } from '@canopy/ui-shared/components/settings/SettingsCard';

/**
 * General's Organization card rows, drawn by the loaded card and its route
 * skeleton alike. Light so the route skeleton can import them.
 */

export const BRANDING_CARD_TITLE = 'Organization';

/** The logo row: the logo, its change and remove buttons, and a file input. */
export function BrandingLogoRow({
  logo,
  hasLogo,
  busy,
  onEdit,
  onRemove,
  children,
}: {
  readonly logo: ReactNode;
  readonly hasLogo: boolean;
  readonly busy: boolean;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
  /** The hidden file input the edit button opens. */
  readonly children?: ReactNode;
}): JSX.Element {
  return (
    <div className={SETTINGS_CARD_ROW_CLASS}>
      <div className="min-w-0">
        <div className="text-s font-medium fg-primary">Logo</div>
        <p className="text-xs text-pretty fg-secondary">
          PNG, JPEG or GIF up to 5 MB, shown as a rounded square.
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {logo}
        <Button
          size="compact"
          variant="secondary"
          onClick={onEdit}
          disabled={busy}
          data-testid="org-logo-edit"
        >
          {hasLogo ? 'Change' : 'Add logo'}
        </Button>
        {hasLogo ? (
          <Button
            size="compact"
            variant="secondary"
            onClick={onRemove}
            disabled={busy}
            data-testid="org-logo-remove"
          >
            Remove
          </Button>
        ) : null}
        {children}
      </div>
    </div>
  );
}

/** The name row; it saves on blur and on Enter. */
export function BrandingNameRow({
  id,
  value,
  disabled,
  onChange,
  onCommit,
}: {
  readonly id?: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
  readonly onCommit: () => void;
}): JSX.Element {
  return (
    <form
      className={SETTINGS_CARD_ROW_CLASS}
      onSubmit={(event) => {
        event.preventDefault();
        onCommit();
      }}
    >
      <div className="min-w-0 flex-1">
        <SettingsRowsRow
          label="Name"
          htmlFor={id}
          control={
            <div className="w-52 shrink-0">
              <TextInput
                id={id}
                density="settings"
                required
                maxLength={120}
                value={value}
                disabled={disabled}
                onChange={(event) => onChange(event.target.value)}
                onBlur={onCommit}
                data-testid="team-name-input"
              />
            </div>
          }
        />
      </div>
    </form>
  );
}
