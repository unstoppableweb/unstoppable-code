import type { Metadata } from 'next';
import { cookies, headers } from 'next/headers';
import localFont from 'next/font/local';
import { buildBrandDefaultThemeCss } from '@canopy/protocol/brand';
import { CookieConsentBanner } from '@/components/cookie-consent-banner';
import { CookieConsentProvider } from '@/components/cookie-consent-provider';
import { InterNormalPreload } from '@/components/inter-normal-preload';
import { WebSurfacedErrorRecording } from '@/components/web-surfaced-error-recording';
import { ThemeProvider } from '@/components/theme-provider';
import {
  BrandProvider,
  type ClientBrandRuntime,
} from '@/components/brand-provider';
import { BackendApiBaseProvider } from '@/components/backend-api-base-provider';
import { StripePublishableKeyProvider } from '@/components/stripe-publishable-key-provider';
import { TopUpFeeProvider } from '@/components/top-up-fee-provider';
import { HostTooltipProvider } from '@canopy/ui-shared/primitives/tooltip-handoff';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { BACKEND_API_BASE_GLOBAL } from '@/lib/backend-api/base';
import { resolveBrowserBackendApiBase } from '@/lib/backend-api/browser-base';
import { getStripeConfig } from '@/lib/billing/config';
import { getAiCreditTopUpFeePercent } from '@/lib/billing/catalog';
import { readRequestCookiePreferences } from '@/lib/cookie-consent/request-cookie';
import { hasMarketingSurface } from '@/lib/marketing-surface';
import { resolveDownloadStartDocument } from '@/lib/downloads/download-start-request';
import { getRequestOrigin } from '@/lib/request-origin';
import { rootDocument } from '@/hosted/registry';
import {
  brandThemeStorageKey,
  buildThemeStorageMigrationScript,
} from '@/lib/theme-storage';
import { buildBrandMetadata } from '@/lib/metadata';
import { socialImageForBrand } from '@/lib/social-image';
import './globals.css';
import { buildSidebarWidthRestoreScript } from '@/components/remote-control/sidebar-rail-width';
import { buildScrollbarModeScript } from '@canopy/ui-shared/lib/scrollbar-mode-script';
import { PANEL_RESIZE_MIN_PX } from '@/components/remote-control/panel-resize-bounds';
import { COMPOSER_ISLAND_CAPTURE_SCRIPT } from '@/components/remote-control/chat/composer-island-capture';
import { INTER_ITALIC_ASSET } from '@/lib/inter-italic-asset';
import {
  INTER_NORMAL_LATIN_ASSET,
  INTER_NORMAL_LATIN_RANGE,
} from '@/lib/inter-normal-latin-asset';

const inter = localFont({
  src: [
    {
      path: '../../../../packages/ui-shared/src/assets/fonts/inter/InterVariable.woff2',
      style: 'normal',
      weight: '400 500',
    },
  ],
  display: 'swap',
  preload: false,
  declarations: [
    {
      prop: 'unicode-range',
      value:
        'U+180-1C3,U+1C5-254,U+256-27B,U+27E-284,U+286-290,U+292-2A4,U+2A6-304,U+306-30A,U+30C,U+30F,U+313,U+315,U+31B,U+323,U+326-328,U+32C,U+337-338,U+342-343,U+346-36F,U+374-376,U+37A-37F,U+384-38A,U+38C,U+38E-3A1,U+3A3-3D7,U+3DC-3DD,U+3F0-3F6,U+3F9-3FA,U+3FC-479,U+480-49D,U+4A0-4FF,U+52F,U+E3F,U+1D00,U+1D0D,U+1D1B,U+1D43,U+1D47-1D49,U+1D4D,U+1D4F-1D50,U+1D52,U+1D56-1D58,U+1D5B,U+1D62-1D65,U+1D9C,U+1DA0,U+1DBB,U+1DBF-1DF5,U+1DFC-1E9B,U+1E9D-1F15,U+1F18-1F1D,U+1F20-1F45,U+1F48-1F4D,U+1F50-1F57,U+1F59,U+1F5B,U+1F5D,U+1F5F-1F7D,U+1F80-1FB4,U+1FB6-1FC4,U+1FC6-1FD3,U+1FD6-1FDB,U+1FDD-1FEF,U+1FF2-1FF4,U+1FF6-1FFE,U+2071,U+207F,U+2090-209C,U+20DB-20DE,U+20E8,U+20F0,U+2126,U+212A-212B,U+2132,U+2160-217F,U+2183-2186,U+2202,U+2205-2206,U+220F,U+2211,U+221A,U+221E,U+222B,U+2236,U+2248,U+2260,U+2264-2265,U+2295-2298,U+27EF,U+27F5-27FA,U+2913,U+2A38,U+2B06,U+2B12-2B13,U+2B1C,U+2B24,U+2C7C,U+2C7F,U+2DFF,U+2E18,U+A69F,U+A7FF,U+A92E,U+E000,U+E002-E05E,U+E06A-E0BD,U+E0C8-E0CC,U+E0DC-E0E6,U+E0F3-E0F5,U+E106,U+E109-E10A,U+E10C-E10F,U+E111-E113,U+E117-E118,U+E121-E122,U+E124,U+E12A-E15E,U+E163,U+E1C3,U+E1D2-E1DF,U+E1E1-E2DC,U+EE01-EE07,U+EE09-EE0A,U+EE0C-EE12,U+EE14,U+EE17,U+EE1D-EE45,U+EE47-EE84,U+EE87-EED6,U+EED8-EEE1,U+F6C3,U+1F12F-1F149,U+1F16A-1F16B,U+1F850,U+1F852',
    },
  ],
  variable: '--font-inter',
});
// Preload the primary normal face and preserve Next's original fallback metrics.
// The original normal file stays available through a complementary unicode range.
// The exact canonical italic
// face must share this first family; a second localFont family would synthesize
// italics from the normal face instead of selecting the real italic glyphs.
const interFamily =
  inter.style.fontFamily.split(',')[0] ?? inter.style.fontFamily;
const interNormalCss = `@font-face{font-family:${interFamily};src:url("${INTER_NORMAL_LATIN_ASSET}") format("woff2");font-style:normal;font-weight:400 500;font-display:swap;unicode-range:${INTER_NORMAL_LATIN_RANGE}}`;
const interItalicCss = `@font-face{font-family:${interFamily};src:url("${INTER_ITALIC_ASSET}") format("woff2");font-style:italic;font-weight:400 500;font-display:swap}`;

// Same bytes the desktop renderer declares in its globals.css: one rendering
// of the code face on both hosts, and no build-time fetch from Google Fonts.
const jetbrainsMono = localFont({
  src: [
    {
      path: '../../../../packages/ui-shared/src/assets/fonts/jetbrains-mono/JetBrainsMonoVariable.woff2',
      style: 'normal',
      weight: '400 500',
    },
    {
      path: '../../../../packages/ui-shared/src/assets/fonts/jetbrains-mono/JetBrainsMonoVariable-Italic.woff2',
      style: 'italic',
      weight: '400 500',
    },
  ],
  display: 'swap',
  // Code text is rarely on a first screen, and preloading both faces queued
  // ~240 KB ahead of the app's own JavaScript. The faces still load as soon as
  // a code span renders.
  preload: false,
  variable: '--font-jetbrains-mono',
});

export async function generateMetadata(): Promise<Metadata> {
  const [brand, origin] = await Promise.all([
    getBrandForCurrentRequest(),
    getRequestOrigin(),
  ]);
  // Every route without its own share image inherits the root card.
  return buildBrandMetadata({
    brand,
    origin,
    images: [socialImageForBrand(brand)],
  });
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // The backend base is a per-request runtime decision (bounded LaunchDarkly
  // read, gated on the proxy's session-scope header), resolved alongside the
  // other request inputs so it adds no serial wait.
  // The deployment's document slots (browser monitoring, marketing tags) load
  // alongside them too, as soon as their own inputs are ready.
  const requestHeadersPromise = headers();
  const brandPromise = getBrandForCurrentRequest();
  const cookieStorePromise = cookies();
  const [brand, cookieStore, requestHeaders, backendApiBase, hostedDocument] =
    await Promise.all([
      brandPromise,
      cookieStorePromise,
      requestHeadersPromise,
      requestHeadersPromise.then(resolveBrowserBackendApiBase),
      Promise.all([
        brandPromise,
        cookieStorePromise,
        requestHeadersPromise,
        getRequestOrigin(),
      ]).then(([documentBrand, documentCookies, documentHeaders, origin]) =>
        rootDocument.resolve({
          hasMarketingSurface: hasMarketingSurface(documentBrand),
          cookieStore: documentCookies,
          requestHeaders: documentHeaders,
          origin: String(origin),
          nonce: documentHeaders.get('x-nonce') ?? undefined,
        }),
      ),
    ]);
  const nonce = requestHeaders.get('x-nonce') ?? undefined;
  const downloadStart = resolveDownloadStartDocument(requestHeaders);
  // Validated on the server with the SAME parser the browser store uses, so
  // the hydrating render and the reconciled client store agree and there is no
  // window in which an optional integration is granted by a disagreement.
  const cookieConsentPreferences = readRequestCookiePreferences(
    brand.id,
    cookieStore,
  );
  // Whether either gated integration could actually DO anything here. Asking a
  // visitor to consent to tracking that cannot run is the thing this prevents,
  // so the test is capability, not mere configuration: the deployment reports
  // whether a session recording could ever start, not merely whether
  // monitoring is configured.
  //
  // Product actions (the Usage analytics category) deliberately do not raise
  // the banner on their own. Where neither marketing tags nor replay can run,
  // guests and anonymous visitors are never asked, so their product actions
  // stay off (fails closed). Signed-in accounts choose Usage analytics in the
  // data choices sheet.
  const { sessionReplayPossible, marketingConfigured } = hostedDocument;
  const hasGatedIntegrations = marketingConfigured || sessionReplayPossible;
  const stripePublishableKey = getStripeConfig()?.publishableKey ?? null;
  const topUpFeePercent = getAiCreditTopUpFeePercent();
  const brandDefaultThemeCss = buildBrandDefaultThemeCss(brand.theme.default);
  const clientBrand = {
    assets: brand.assets,
    cliName: brand.cliName,
    displayName: brand.displayName,
    id: brand.id,
    internalName: brand.internalName,
    serverDisplayName: brand.serverDisplayName,
    tools: brand.tools,
    web: brand.web,
  } satisfies ClientBrandRuntime;
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* A refresh pragma is valid only in head. Keep it inside noscript so
            JS-enabled documents use only the nonce-bearing page bootstrap. */}
        {downloadStart?.refreshContent && (
          <noscript>
            <meta httpEquiv="refresh" content={downloadStart.refreshContent} />
          </noscript>
        )}
      </head>
      <body
        className={`${inter.variable} ${jetbrainsMono.variable} antialiased`}
      >
        {/*
          Publishes the resolved backend API base before ANY client bundle runs.
          This transport is required, not belt-and-braces: `lib/auth-client.ts`
          calls `createAuthClient(...)` at module scope, so a React-context-only
          delivery would resolve after the auth client is already constructed.
          <BackendApiBaseProvider> below reads the same value for components.
          Chromium hides nonce attribute values after parsing, so suppress the
          otherwise-spurious server-nonce/client-empty hydration warning.
        */}
        <script
          id="backend-api-base"
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html: `window.${BACKEND_API_BASE_GLOBAL}=${JSON.stringify(
              backendApiBase,
            ).replace(/</g, '\\u003c')};`,
          }}
        />
        {hostedDocument.landingCaptureScript !== null && (
          <script
            id="page-visit-capture"
            nonce={nonce}
            suppressHydrationWarning
            dangerouslySetInnerHTML={{
              __html: hostedDocument.landingCaptureScript,
            }}
          />
        )}
        {hostedDocument.continuationCleanupScript !== null && (
          <script
            id="page-visit-continuation-cleanup"
            nonce={nonce}
            suppressHydrationWarning
            dangerouslySetInnerHTML={{
              __html: hostedDocument.continuationCleanupScript,
            }}
          />
        )}
        {/*
          Must precede <ThemeProvider> so it runs before the next-themes inline
          script reads storage -- next-themes renders that script as the first
          child of its own provider. Carries a pre-brand-scoped color mode
          forward instead of silently resetting the user. The ordering is
          asserted by `app/__tests__/layout-theme-migration.test.tsx`; see
          `lib/theme-storage.ts` for why the legacy key survives and when this
          can be retired. It needs the same nonce hydration suppression as the
          transport bootstrap above.
        */}
        {/*
          Restores the rail width the user last dragged to before first paint,
          so the server-rendered frame opens at it rather than at the default
          and snapping once the frame hydrates. A no-op on pages with no rail.
        */}
        <script
          id="sidebar-width-restore"
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html: buildSidebarWidthRestoreScript(PANEL_RESIZE_MIN_PX),
          }}
        />
        {/*
          Publishes the scrollbar mode (`data-scrollbars`) the shared
          scrollbar hook would set after hydration, before first paint, so
          scrollbar widths and the overlay rails do not change once the app
          hydrates. The same probe as the hook; nonce-bearing like the scripts
          around it.
        */}
        <script
          id="scrollbar-mode"
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: buildScrollbarModeScript() }}
        />
        {/*
          Records what is typed into the composer's server-rendered stand-in
          before hydration, which resets that field; the stand-in restores it
          on mount. See `composer-island-capture.ts`.
        */}
        <script
          id="composer-island-capture"
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: COMPOSER_ISLAND_CAPTURE_SCRIPT }}
        />
        <script
          id="brand-theme-storage-migration"
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html: buildThemeStorageMigrationScript(brand.id),
          }}
        />
        {/*
          Both analytics initializers live INSIDE the consent provider, and the
          banner lives inside the brand/theme providers so it renders with the
          same tokens as the rest of the app.
        */}
        <CookieConsentProvider
          brandId={brand.id}
          initialPreferences={cookieConsentPreferences}
          hasGatedIntegrations={hasGatedIntegrations}
          sessionReplayConfigured={sessionReplayPossible}
          marketingConfigured={marketingConfigured}
        >
          {hostedDocument.telemetryInit}
          {/*
            Registers before this route subtree's passive effects. Earlier
            layout/render calls and independently hydrated trees are outside
            this ordering guarantee; delivery uses the existing RUM queue.
          */}
          <WebSurfacedErrorRecording />
          {hostedDocument.marketingTagsInit}
          <style
            id="brand-default-theme"
            dangerouslySetInnerHTML={{ __html: brandDefaultThemeCss }}
          />
          {/*
            A Client Component on purpose: a <link rel="preload"> rendered
            here would also become a server-component preload hint and be
            emitted twice. See `inter-normal-preload.tsx`.
          */}
          <InterNormalPreload nonce={nonce} />
          <style
            id="inter-normal-primary-face"
            nonce={nonce}
            suppressHydrationWarning
            dangerouslySetInnerHTML={{ __html: interNormalCss }}
          />
          <style
            id="inter-italic-face"
            nonce={nonce}
            suppressHydrationWarning
            dangerouslySetInnerHTML={{ __html: interItalicCss }}
          />
          <ThemeProvider
            nonce={nonce}
            attribute="class"
            defaultTheme={brand.theme.defaultColorMode}
            storageKey={brandThemeStorageKey(brand.id)}
            enableSystem
            disableTransitionOnChange
          >
            <BrandProvider brand={clientBrand}>
              <BackendApiBaseProvider backendApiBase={backendApiBase}>
                <StripePublishableKeyProvider
                  publishableKey={stripePublishableKey}
                >
                  <TopUpFeeProvider feePercent={topUpFeePercent}>
                    <HostTooltipProvider>{children}</HostTooltipProvider>
                  </TopUpFeeProvider>
                </StripePublishableKeyProvider>
              </BackendApiBaseProvider>
              <CookieConsentBanner />
            </BrandProvider>
          </ThemeProvider>
        </CookieConsentProvider>
      </body>
    </html>
  );
}
