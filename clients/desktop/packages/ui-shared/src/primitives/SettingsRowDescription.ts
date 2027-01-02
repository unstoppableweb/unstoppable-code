import { createContext, useContext } from 'react';

export const SettingsRowDescriptionContext = createContext<string | undefined>(
  undefined,
);

export function useSettingsRowDescriptionId(): string | undefined {
  return useContext(SettingsRowDescriptionContext);
}
