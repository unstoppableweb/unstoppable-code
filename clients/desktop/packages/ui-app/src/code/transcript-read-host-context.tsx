'use client';
import { createContext, type ReactNode } from 'react';
import type { TranscriptReadSource } from '@canopy/app-core';
import type { DelegationBlockRenderer } from './DelegationRowBlocks';
import type {
  DelegationChildRowDisplay,
  DelegationChildRowEntry,
} from './delegation-child-rows';

export interface TranscriptReadHost {
  readonly source: TranscriptReadSource;
  readonly renderRows: (
    entries: readonly DelegationChildRowEntry[],
    display?: DelegationChildRowDisplay,
  ) => ReactNode;
  readonly epoch: number;
  readonly v2Available?: boolean;
  readonly renderBlock?: DelegationBlockRenderer;
}

export const TranscriptReadHostContext =
  createContext<TranscriptReadHost | null>(null);
