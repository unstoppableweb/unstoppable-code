import type { SharedAutomationDocument } from '@canopy/protocol/automations';

export interface CuratedAutomationSeed {
  key: string;
  automation: SharedAutomationDocument;
  categories?: string[];
  popular?: boolean;
  sortOrder?: number;
  authorName?: string;
  authorUrl?: string;
  docsUrl?: string;
  internalNotes?: string;
  brands?: string[];
}

export const CURATED_AUTOMATION_SEEDS: readonly CuratedAutomationSeed[] = [];
