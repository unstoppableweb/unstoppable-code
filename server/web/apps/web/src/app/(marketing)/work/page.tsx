import { buildBrandMetadata } from '@/lib/metadata';
import { siteCanonicalOrigin } from '@/lib/seo/site-origin';
import type { JSX } from 'react';
import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { unstable_rethrow } from 'next/navigation';
import { UnstoppableCodeLanding } from '@/components/unstoppable-code-landing';
import { RouteJsonLd } from '@/components/seo/json-ld';
import { faqItems } from '@/components/unstoppable-comparison-data';
import { buildFaqPageJsonLd } from '@/lib/seo/structured-data';
import {
  resolveMarketingChromeFlags,
  resolveMarketingViewerSession,
  type MarketingViewerSession,
} from '@/lib/marketing-chrome-flags';
import { resolveMarketingDownloadConfig } from '@/lib/marketing-download-config';
import { requireMarketingBrandForCurrentRequest } from '@/lib/unstoppable-marketing-brand';
import { getFreshSessionUser } from '@/lib/account/auth-gate-service';
import { isSignedOutComposerEnabledForAnonymous } from '@/lib/feature-flags/signed-out-composer';
import {
  loadCloudModelCatalogForAnonymous,
  loadCloudModelCatalogForUser,
  type CloudModelCatalogResponse,
} from '@/lib/cloud/model-catalog';
import { loggerFor } from '@/lib/logger';

const log = loggerFor('work-page');

interface WorkComposerProps {
  readonly isGuest: boolean;
  readonly availableModels: CloudModelCatalogResponse;
  readonly signedIn: boolean;
}

async function loadWorkComposer(
  session: MarketingViewerSession,
  currentHeaders: Headers,
): Promise<WorkComposerProps | undefined> {
  try {
    if (!(await isSignedOutComposerEnabledForAnonymous())) return undefined;

    if (session === null) {
      return {
        availableModels: await loadCloudModelCatalogForAnonymous(),
        signedIn: false,
        isGuest: true,
      };
    }
    const accountUser = await getFreshSessionUser(currentHeaders);
    if (accountUser === null) {
      log.warn('work composer omitted; session did not resolve to an account');
      return undefined;
    }
    return {
      availableModels: await loadCloudModelCatalogForUser(accountUser.id, {
        guestDisplayDefault: accountUser.isAnonymous,
        workOwner: undefined,
      }),
      signedIn: true,
      isGuest: accountUser.isAnonymous,
    };
  } catch (error) {
    unstable_rethrow(error);
    log.warn('work composer catalog unavailable; using prompt handoff', {
      error,
    });
    return undefined;
  }
}

export async function generateMetadata(): Promise<Metadata> {
  const brand = await requireMarketingBrandForCurrentRequest();
  const productName = brand.web.title || brand.displayName;
  return buildBrandMetadata({
    brand,
    origin: new URL(siteCanonicalOrigin()),
    canonicalPath: '/work',
    absoluteTitle: true,
    title: `${productName} Work | AI Agents for Business`,
    description:
      'Put AI agents for business to work across research, planning, writing, and follow-ups.',
  });
}

export default async function WorkPage(): Promise<JSX.Element> {
  const [brand, currentHeaders] = await Promise.all([
    requireMarketingBrandForCurrentRequest(),
    headers(),
  ]);
  let session: MarketingViewerSession;
  let sessionReadFailed = false;
  try {
    session = await resolveMarketingViewerSession(currentHeaders);
  } catch (error) {
    unstable_rethrow(error);
    log.warn('Failed to resolve work viewer session; rendering anonymously', {
      error,
    });
    session = null;
    sessionReadFailed = true;
  }
  const [chrome, heroDownload, workComposer] = await Promise.all([
    resolveMarketingChromeFlags({ viewerSession: session }),
    resolveMarketingDownloadConfig(brand.displayName, brand, {
      userAgent: currentHeaders.get('user-agent'),
    }),
    sessionReadFailed
      ? Promise.resolve(undefined)
      : loadWorkComposer(session, currentHeaders),
  ]);
  return (
    <>
      <RouteJsonLd entities={[buildFaqPageJsonLd(faqItems(brand.web.title))]} />
      <UnstoppableCodeLanding
        productName={brand.web.title}
        autoActivateSignups={chrome.autoActivateSignups}
        heroDownload={heroDownload}
        pendingSession={chrome.pendingSession}
        signedIn={chrome.signedIn}
        mobileApps={brand.web.mobileApps}
        variant="work"
        workComposer={workComposer}
      />
    </>
  );
}
