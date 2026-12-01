import { ImageResponse } from 'next/og';
import { getBrandForCurrentRequest } from '@/lib/brand';
import {
  formatCardValue,
  formatImpact,
  formatTokens,
} from '@/components/team/statistics/format';
import type { TelemetryHeadlineCard } from '@canopy/protocol/telemetry';
import { loadPublicProfile } from './profile-page-data';

// Buffer (for the SVG logo data URI) requires the Node.js runtime.
export const runtime = 'nodejs';

export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';
export const alt = 'Public profile';

function cardValue(cards: TelemetryHeadlineCard[], key: string): number | null {
  const card = cards.find((c) => c.key === key);
  return card ? card.value : null;
}

interface ImageParams {
  params: Promise<{ username: string }>;
}

/**
 * Dynamic branded OG / Twitter card for a public profile: leads with tokens
 * processed and dollars of AI work orchestrated (every unfurl doubles as an ad).
 * Fail-closed 404 when the profile does not resolve, byte-identical to the page.
 */
export default async function ProfileOpengraphImage({
  params,
}: ImageParams): Promise<ImageResponse | Response> {
  const { username } = await params;
  const [profile, brand] = await Promise.all([
    loadPublicProfile(username),
    getBrandForCurrentRequest(),
  ]);
  if (!profile) {
    return new Response(null, { status: 404 });
  }

  const theme = brand.theme.default.light;
  const logoDataUri = `data:image/svg+xml;base64,${Buffer.from(
    brand.assets.logoSvgContent,
  ).toString('base64')}`;
  const tokens = cardValue(profile.lifetimeCards, 'totalTokens') ?? 0;
  const orchestratedUsd = cardValue(profile.lifetimeCards, 'totalCostUsd');

  return new ImageResponse(
    <div
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        backgroundColor: theme.bgBase,
        color: theme.fgPrimary,
        padding: '80px',
      }}
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'row',
          alignItems: 'center',
          gap: '24px',
        }}
      >
        <img
          src={logoDataUri}
          alt=""
          width={64}
          height={64}
          style={{ width: '64px', height: '64px' }}
        />
        <div style={{ display: 'flex', fontSize: '32px', fontWeight: 600 }}>
          {brand.web.title}
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        <div style={{ display: 'flex', fontSize: '44px', fontWeight: 700 }}>
          {profile.identity.name}
        </div>
        <div
          style={{
            display: 'flex',
            fontSize: '28px',
            color: theme.fgSecondary,
          }}
        >
          @{profile.identity.username} · Impact{' '}
          {formatImpact(profile.impactScore)}
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
        <div style={{ display: 'flex', fontSize: '96px', fontWeight: 700 }}>
          {formatTokens(tokens)}
        </div>
        <div
          style={{
            display: 'flex',
            fontSize: '30px',
            color: theme.fgSecondary,
          }}
        >
          tokens processed
          {orchestratedUsd !== null
            ? ` · ${formatCardValue(orchestratedUsd, 'currency')} of AI work orchestrated`
            : ''}
        </div>
      </div>
    </div>,
    size,
  );
}
