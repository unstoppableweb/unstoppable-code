import type {
  OrgTranscriptAccessEvent,
  OrgTranscriptExport,
  OrgTranscriptMember,
} from '@canopy/protocol/canopy-core/core';
import type { OrganizationTranscriptView } from '@canopy/protocol/settings';

export const TRANSCRIPT_RANGE_PRESETS = [1, 7, 30, 90, 365] as const;
export type TranscriptRangePreset = (typeof TRANSCRIPT_RANGE_PRESETS)[number];
export const DEFAULT_TRANSCRIPT_RANGE: TranscriptRangePreset = 30;

const RANGE_LABELS: Readonly<Record<TranscriptRangePreset, string>> = {
  1: 'Today',
  7: 'Last 7 days',
  30: 'Last 30 days',
  90: 'Last 90 days',
  365: 'Last 12 months',
};

export function transcriptRangeLabel(preset: TranscriptRangePreset): string {
  return RANGE_LABELS[preset];
}

export interface TranscriptRange {
  readonly from: string;
  readonly to: string;
}

export function transcriptRangeForPreset(
  days: TranscriptRangePreset,
  now: Date = new Date(),
): TranscriptRange {
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const start = new Date(
    end.getFullYear(),
    end.getMonth(),
    end.getDate() - days,
  );
  return { from: start.toISOString(), to: end.toISOString() };
}

const MONTH_DAY = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
});
const MONTH_DAY_YEAR = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});
const TIME = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric',
  minute: '2-digit',
});

export function formatTranscriptRange(range: TranscriptRange): string {
  const from = new Date(range.from);
  const lastDay = new Date(Date.parse(range.to) - 1);
  if (from.toDateString() === lastDay.toDateString()) {
    return MONTH_DAY_YEAR.format(lastDay);
  }
  const start =
    from.getFullYear() === lastDay.getFullYear()
      ? MONTH_DAY.format(from)
      : MONTH_DAY_YEAR.format(from);
  return `${start} to ${MONTH_DAY_YEAR.format(lastDay)}`;
}

export function formatTranscriptDate(iso: string, now = new Date()): string {
  const date = new Date(iso);
  return date.getFullYear() === now.getFullYear()
    ? MONTH_DAY.format(date)
    : MONTH_DAY_YEAR.format(date);
}

export function formatTranscriptDateTime(
  iso: string,
  now = new Date(),
): string {
  return `${formatTranscriptDate(iso, now)}, ${TIME.format(new Date(iso))}`;
}

export function formatTranscriptActivity(
  iso: string,
  now = new Date(),
): string {
  const elapsed = now.getTime() - Date.parse(iso);
  const minute = 60 * 1000;
  const hour = 60 * minute;
  if (elapsed < minute) return 'Just now';
  if (elapsed < hour) return `${Math.floor(elapsed / minute)} min ago`;
  if (elapsed < 24 * hour) return `${Math.floor(elapsed / hour)} h ago`;
  return formatTranscriptDate(iso, now);
}

export function formatSessionTimeRange(fromIso: string, toIso: string): string {
  const from = new Date(fromIso);
  const to = new Date(toIso);
  const sameDay = from.toDateString() === to.toDateString();
  const start = `${formatTranscriptDate(fromIso)}, ${TIME.format(from)}`;
  return sameDay
    ? `${start} to ${TIME.format(to)}`
    : `${start} to ${formatTranscriptDate(toIso)}, ${TIME.format(to)}`;
}

const COST = new Intl.NumberFormat(undefined, {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatTranscriptCost(usd: number | null): string {
  return usd === null ? '—' : COST.format(usd);
}

const COUNT = new Intl.NumberFormat();

export function formatCount(value: number): string {
  return COUNT.format(value);
}

export function sessionCountLabel(count: number): string {
  return `${formatCount(count)} ${count === 1 ? 'session' : 'sessions'}`;
}

export function turnCountLabel(count: number): string {
  return `${formatCount(count)} ${count === 1 ? 'turn' : 'turns'}`;
}

export function formatTranscriptBytes(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB'] as const;
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  if (unit === 0) return `${formatCount(bytes)} bytes`;
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${units[unit]}`;
}

export function memberName(member: OrgTranscriptMember | null): string {
  return member?.name ?? 'Former member';
}

export function exportIncludesLabel(
  item: Pick<OrgTranscriptExport, 'includePlans' | 'includeSummaries'>,
): string {
  const parts = ['Transcripts'];
  if (item.includePlans) parts.push('plans');
  if (item.includeSummaries) parts.push('summaries');
  return parts.join(', ');
}

export function exportPreparingLabel(
  requestedAt: string,
  now = new Date(),
): string {
  const age = formatTranscriptActivity(requestedAt, now);
  return age === 'Just now' ? 'Started just now' : `Started ${age}`;
}

export function exportExpiryLabel(expiresAt: string, now = new Date()): string {
  const days = Math.ceil(
    (Date.parse(expiresAt) - now.getTime()) / (24 * 60 * 60 * 1000),
  );
  if (days <= 0) return 'Expires today';
  return days === 1 ? 'Expires in 1 day' : `Expires in ${days} days`;
}

const FAILURE_REASONS: Readonly<
  Record<NonNullable<OrgTranscriptExport['failureReason']>, string>
> = {
  unreadable: "Some transcripts couldn't be read",
  too_large: 'Too large. Try a shorter range.',
  storage_unavailable: "Couldn't save the file",
};

export function exportFailureReason(
  reason: OrgTranscriptExport['failureReason'],
): string | null {
  return reason === null ? null : FAILURE_REASONS[reason];
}

const FORMAT_LABELS = { md: 'Markdown', jsonl: 'JSONL' } as const;

export interface AccessEventSentence {
  readonly before: string;
  readonly branch: string | null;
  readonly after: string;
}

export function accessEventSentence(
  event: OrgTranscriptAccessEvent,
): AccessEventSentence {
  const subject = `${memberName(event.subject)}'s session`;
  const exportDate =
    event.exportRequestedAt === null
      ? null
      : formatTranscriptDate(event.exportRequestedAt);
  switch (event.type) {
    case 'session_viewed':
      return {
        before: `viewed ${subject}`,
        branch: event.sessionBranchName,
        after: '',
      };
    case 'session_downloaded':
      return {
        before: `downloaded ${subject}`,
        branch: event.sessionBranchName,
        after: event.format === null ? '' : `(${FORMAT_LABELS[event.format]})`,
      };
    case 'export_requested':
      return {
        before:
          event.sessionCount === null
            ? 'started an export'
            : `started an export of ${sessionCountLabel(event.sessionCount)}`,
        branch: null,
        after: '',
      };
    case 'export_downloaded':
      return {
        before:
          exportDate === null
            ? 'downloaded an export'
            : `downloaded the export from ${exportDate}`,
        branch: null,
        after: '',
      };
    case 'export_deleted':
      return {
        before:
          exportDate === null
            ? 'deleted an export'
            : `deleted the export from ${exportDate}`,
        branch: null,
        after: '',
      };
  }
}

export function transcriptsViewHref(
  orgId: string,
  view: OrganizationTranscriptView,
): string {
  const base = `/organization/${orgId}/transcripts`;
  return view === 'sessions' ? base : `${base}/${view}`;
}

export function transcriptSessionHref(
  orgId: string,
  sessionId: string,
): string {
  return `/organization/${orgId}/transcripts/sessions/${sessionId}`;
}

function encoded(segment: string): string {
  return encodeURIComponent(segment);
}

export function sessionDownloadPath(
  orgId: string,
  sessionId: string,
  format: 'md' | 'jsonl',
): string {
  return `/api/v1/settings/organization/${encoded(orgId)}/transcripts/sessions/${encoded(sessionId)}/download?format=${format}`;
}

export function exportDownloadPath(orgId: string, exportId: string): string {
  return `/api/v1/settings/organization/${encoded(orgId)}/transcripts/exports/${encoded(exportId)}/download`;
}
