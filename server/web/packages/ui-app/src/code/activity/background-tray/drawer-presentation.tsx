'use client';
import { createContext } from 'react';
export const DrawerRowPresentationContext = createContext<
  'legacy' | 'drawer' | 'modal'
>('legacy');

export const DRAWER_ROW_LIST_CLASS = 'flex flex-col';
