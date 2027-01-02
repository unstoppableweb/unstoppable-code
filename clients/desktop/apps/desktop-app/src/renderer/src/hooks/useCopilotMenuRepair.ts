import { useRef } from 'react';
import type { ModelPickerMenuControls } from '@canopy/ui-shared';
import {
  useCopilotRefusalRepair,
  type CopilotRefusalRepair,
} from './useCopilotRefusalRepair';

export interface CopilotMenuRepair extends Pick<
  CopilotRefusalRepair,
  'message' | 'dialog'
> {
  readonly action:
    | {
        readonly label: string;
        readonly busy: boolean;
        readonly onSelect: (controls: ModelPickerMenuControls) => void;
      }
    | undefined;
}

export function useCopilotMenuRepair(
  refusal: Parameters<typeof useCopilotRefusalRepair>[0],
  readAgain: () => void,
  ownerDocument: Document | undefined,
): CopilotMenuRepair {
  const dismissMenu = useRef<() => void>(() => undefined);
  const { message, action, dialog } = useCopilotRefusalRepair(
    refusal,
    readAgain,
    {
      ...(ownerDocument ? { ownerDocument } : {}),
      onAsk: () => dismissMenu.current(),
    },
  );
  return {
    message,
    action: action && {
      label: action.label,
      busy: action.busy,
      onSelect: (controls): void => {
        dismissMenu.current = controls.dismissMenu;
        action.run();
      },
    },
    dialog,
  };
}
