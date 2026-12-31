'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type {
  LabsExperimentRowView,
  LabsExperimentsSectionLayout,
} from '@canopy/ui-shared/components';

export interface LabsSettingsPort {
  readonly rows: readonly LabsExperimentRowView[];
  readonly error: string | null;
  readonly errorDetails?: string;
  readonly onToggle: (experimentId: string, enabled: boolean) => void;
  readonly layout?: LabsExperimentsSectionLayout;
  readonly trailingRows?: ReactNode;
}

const LabsSettingsPortContext = createContext<LabsSettingsPort | null>(null);

export function LabsSettingsPortProvider({
  value,
  children,
}: {
  readonly value: LabsSettingsPort;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <LabsSettingsPortContext.Provider value={value}>
      {children}
    </LabsSettingsPortContext.Provider>
  );
}

export function useLabsSettingsPort(): LabsSettingsPort | null {
  return useContext(LabsSettingsPortContext);
}
