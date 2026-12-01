import type { JSX } from 'react';
import { touchField } from '@canopy/ui-app/workflows';
import {
  Button,
  FormField,
  Stack,
  TextArea,
} from '@canopy/ui-shared/components';

/**
 * The "Only continue if" card's panel (CAN-7836 phase 07): an automation's
 * If command, edited in the same form field the Trigger tab writes. Its
 * generator and variables stay in the Trigger tab.
 */
export function AutomationConditionSetup({
  command,
  onChange,
  onMore,
  readonly = false,
}: {
  readonly command: string;
  readonly onChange: (command: string) => void;
  readonly onMore: () => void;
  readonly readonly?: boolean;
}): JSX.Element {
  return (
    <Stack gap="section" data-testid="automation-condition-setup">
      <FormField
        label="If command"
        description="A shell command that runs first. The automation continues only when it exits with 0."
      >
        {(control) => (
          <TextArea
            {...control}
            mono
            rows={6}
            spellCheck={false}
            value={command}
            disabled={readonly}
            data-testid="automation-condition-command"
            onChange={(event): void => {
              // Any write, as the Trigger tab's, drops a generated command
              // asked for before it.
              touchField('automation-if-command');
              if (event.target.value !== command) onChange(event.target.value);
            }}
          />
        )}
      </FormField>
      <Button
        className="self-start"
        variant="ghost"
        size="compact"
        data-testid="automation-condition-more"
        onClick={onMore}
      >
        More If command settings
      </Button>
    </Stack>
  );
}
