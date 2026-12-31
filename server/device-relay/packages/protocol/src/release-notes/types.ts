export interface ReleaseHighlight {
  readonly title: string;
  readonly description?: string;
}

export interface ReleaseNotesDetail {
  readonly heading: string;
  readonly items: readonly string[];
}

export interface ReleaseNotesEntry {
  readonly version: string;
  readonly releasedOn?: string;
  readonly headline?: string;
  readonly highlights: readonly ReleaseHighlight[];
  readonly details?: readonly ReleaseNotesDetail[];
}

export interface ParsedReleaseVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly rc: number | null;
  readonly normalized: string;
}

export interface ReleaseHighlightsEligibility {
  readonly currentVersion: string;
  readonly lastSeenVersion: string | null;
  readonly onboardingCompletedAtInitialSnapshot: boolean;
}

export type ReleaseHighlightsDecision =
  | {
      readonly action: 'show';
      readonly entry: ReleaseNotesEntry;
      readonly version: string;
    }
  | { readonly action: 'none' };
