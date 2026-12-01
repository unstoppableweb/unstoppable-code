// Browser-safe digest archive and profile-feature contracts. They now live in
// `@canopy/protocol/settings` so the hosted settings table, desktop, and web
// share one definition; this module keeps the existing web import path.

export type {
  DigestArchiveCadence,
  DigestArchiveStatus,
  DigestArchiveVariant,
  DigestArchiveItem,
  DigestProfileAudience,
  MemberProfileDigestListResponse,
  DigestProfileFeatureResponse,
  DigestReportData,
} from '@canopy/protocol/settings';
