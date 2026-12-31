import type { JSX, Ref } from 'react';
import {
  FieldButton,
  FormField,
  TextInput,
  type TextInputDensity,
} from '@canopy/ui-shared/components';
import { EyeIcon, EyeOffIcon } from '@canopy/ui-shared/icons/AppIcons';

export interface CanopyCloudApiKeyFieldProps {
  value: string;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  visible: boolean;
  onToggleVisible: () => void;
  disabled?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  density?: Exclude<TextInputDensity, 'compact'>;
}

export function CanopyCloudApiKeyField({
  value,
  onChange,
  visible,
  onToggleVisible,
  disabled = false,
  inputRef,
  density = 'default',
}: CanopyCloudApiKeyFieldProps): JSX.Element {
  const iconSize = density === 'settings' ? 14 : 16;
  return (
    <FormField label="API key">
      {(control) => (
        <TextInput
          {...control}
          ref={inputRef}
          density={density}
          type={visible ? 'text' : 'password'}
          mono
          value={value}
          onChange={onChange}
          disabled={disabled}
          placeholder="csk_xxxxxxxxxxxxxxxxxxxx"
          data-testid="settings-account-canopy-cloud-api-key-input"
          trailing={
            <FieldButton
              tone="ghost"
              data-settings-control="field"
              onClick={onToggleVisible}
              aria-label={visible ? 'Hide API key' : 'Show API key'}
              icon={
                visible ? (
                  <EyeOffIcon size={iconSize} aria-hidden />
                ) : (
                  <EyeIcon size={iconSize} aria-hidden />
                )
              }
            />
          }
        />
      )}
    </FormField>
  );
}
