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

/**
 * Operator-reviewed built-in catalog entries. An entry without an explicit
 * brand remains inactive so adding source data cannot publish it by accident.
 */
export const CURATED_AUTOMATION_SEEDS: readonly CuratedAutomationSeed[] = [];
