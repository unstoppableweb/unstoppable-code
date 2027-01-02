import { createContext } from 'react';

export type LabColorMode = 'light' | 'dark';

export const LabColorModeContext = createContext<LabColorMode>('light');

export const LabBrandDisplayNameContext = createContext('');
