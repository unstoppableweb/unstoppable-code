export type DigestArchiveCadence = 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'ON_DEMAND';

export type DigestArchiveStatus =
  | 'PENDING'
  | 'GENERATING'
  | 'READY'
  | 'SKIPPED_EMPTY'
  | 'SKIPPED_INELIGIBLE'
  | 'FAILED';

export type DigestArchiveVariant = 'FULL' | 'NUDGE';

export interface DigestArchiveItem {
  externalId: string;
  cadence: DigestArchiveCadence;
  periodStart: string;
  periodEnd: string;
  headline: string | null;
  variant: DigestArchiveVariant;
  status: DigestArchiveStatus;
  billedCredits: number | null;
  createdAt: string;
}

export interface DigestProfileAudience {
  organizationId: string;
  organizationName: string;
  featured: boolean;
  lapsed: boolean;
}

export interface MemberProfileDigestListResponse {
  items: DigestArchiveItem[];
}

export interface DigestProfileFeatureResponse {
  organizationId: string;
  featured: boolean;
}

export interface DigestReportData {
  externalId: string;
  subjectType: string;
  cadence: string;
  periodStart: string;
  periodEnd: string;
  headline: string | null;
  executiveSummaryMarkdown: string | null;
  bodyMarkdown: string | null;
  metrics: unknown;
  variant: string;
}

export interface AccountDigestDetail extends DigestReportData {
  sharingEnabled?: boolean;
  shareSlug?: string;
  sharePath?: string;
}

export type DigestShareUpdateRequest =
  | { action: 'rotate' }
  | { action: 'set-sharing'; sharingEnabled: boolean };

export interface DigestOnDemandRequest {
  startDate: string;
  endDate: string;
}

export interface DigestOnDemandRequestResult {
  status: 'already_exists' | 'enqueued' | 'publishing_disabled';
  digestExternalId: string;
}

export interface DigestRequestCredits {
  spendable: boolean;
  balanceCredits: number;
  fundingKey: number;
  fundingLabel: string | null;
}
