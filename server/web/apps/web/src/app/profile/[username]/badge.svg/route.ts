import { loadPublicProfile } from '../profile-page-data';
import { getBrandForCurrentRequest } from '@/lib/brand';
import {
  formatCardValue,
  formatImpact,
} from '@/components/team/statistics/format';
import { publicRoute } from '@/lib/observability/api-route';
import type { TelemetryHeadlineCard } from '@canopy/protocol/telemetry';

const CACHEABLE_HEADERS = {
  'Content-Type': 'image/svg+xml; charset=utf-8',
  'Cache-Control': 'public, max-age=3600, stale-while-revalidate=86400',
} as const;

const NOT_FOUND_HEADERS = {
  'Content-Type': 'image/svg+xml; charset=utf-8',
  'Cache-Control': 'no-store',
} as const;

/** Escape the five XML entities so interpolated text can never break the SVG. */
function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Rough per-character width at 11px (approximation; shields.io uses ~7px). */
function approxTextWidth(text: string): number {
  return text.length * 6.5 + 12;
}

function cardValue(cards: TelemetryHeadlineCard[], key: string): number | null {
  const card = cards.find((c) => c.key === key);
  return card ? card.value : null;
}

interface BadgeSegment {
  text: string;
  bg: string;
}

function renderBadge(segments: BadgeSegment[], fg: string): string {
  const height = 20;
  let x = 0;
  const rects: string[] = [];
  const labels: string[] = [];
  for (const segment of segments) {
    const width = Math.round(approxTextWidth(segment.text));
    rects.push(
      `<rect x="${x}" width="${width}" height="${height}" fill="${segment.bg}"/>`,
    );
    labels.push(
      `<text x="${x + width / 2}" y="14" fill="${fg}" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle">${xmlEscape(
        segment.text,
      )}</text>`,
    );
    x += width;
  }
  const total = x;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${height}" role="img" aria-label="${xmlEscape(
    segments.map((s) => s.text).join(' '),
  )}"><rect rx="3" width="${total}" height="${height}" fill="#000" fill-opacity="0"/>${rects.join(
    '',
  )}${labels.join('')}</svg>`;
}

interface RouteContext {
  params: Promise<{ username: string }>;
}

/**
 * README badge SVG for a public profile: impact score + AI work orchestrated +
 * savings. The cost/savings segments are omitted when the owner hid cost (the
 * profile response already strips those cards). Fail-closed 404 (no-store) when
 * the profile does not resolve, byte-identical to every other unknown path.
 */
export const GET = publicRoute(
  'profile/[username]/badge.svg',
  async (_request: Request, context: RouteContext): Promise<Response> => {
    const { username } = await context.params;
    const [profile, brand] = await Promise.all([
      loadPublicProfile(username),
      getBrandForCurrentRequest(),
    ]);
    if (!profile) {
      return new Response(
        '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
        { status: 404, headers: NOT_FOUND_HEADERS },
      );
    }

    const theme = brand.theme.default.light;
    const orchestratedUsd = cardValue(profile.lifetimeCards, 'totalCostUsd');
    const savingsUsd = cardValue(profile.lifetimeCards, 'savingsUsd');

    const segments: BadgeSegment[] = [
      {
        text: `impact ${formatImpact(profile.impactScore)}`,
        bg: theme.bgSecondary,
      },
    ];
    if (orchestratedUsd !== null) {
      segments.push({
        text: `${formatCardValue(orchestratedUsd, 'currency')} orchestrated`,
        bg: theme.bgAccent,
      });
    }
    if (savingsUsd !== null && savingsUsd > 0) {
      segments.push({
        text: `${formatCardValue(savingsUsd, 'currency')} saved`,
        bg: theme.bgSecondary,
      });
    }

    return new Response(renderBadge(segments, theme.fgPrimary), {
      status: 200,
      headers: CACHEABLE_HEADERS,
    });
  },
);
