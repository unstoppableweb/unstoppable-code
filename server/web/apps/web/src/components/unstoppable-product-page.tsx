import type { JSX } from 'react';
import Image from 'next/image';
import type { BrandWebMobileApps } from '@canopy/protocol/brand';
import { PluginsIcon } from '@canopy/ui-shared/icons/AppIcons';
import type { ProductPageDefinition } from '@/content/unstoppable-product-pages';
import {
  productFeaturePanels,
  productHomeFeatureOrder,
} from '@/content/unstoppable-product-panels';
import { productPageFaqs } from '@/lib/landing-copy';
import {
  FeatureShowcase,
  type LandingFeature,
} from '@/components/marketing-feature-showcase';
import { WorkStyleComposer } from '@/components/marketing-work-composer';
import {
  LandingFooter,
  LandingHeader,
} from '@/components/unstoppable-landing-chrome';
import {
  MarketingHeroActions,
  MarketingComposerDownload,
} from '@/components/marketing-hero-actions';
import {
  WORK_PLUGIN_PROMPTS,
  type MarketingComposerPrompt,
} from '@/components/marketing-composer-data';
import type { MarketingDownloadConfig } from '@/lib/marketing-download-config';
import {
  PRODUCT_GRAPHICS,
  type ProductGraphicKind,
} from '@/content/unstoppable-product-graphics';
import {
  HomeCompareSection,
  HomeDevelopersSection,
  HomeFaqSection,
  HomeAgentProviders,
  HomeHeroPreview,
  HomeFrontierSection,
  HomeFeatureSections,
  OrderedHomeFeature,
} from '@/components/unstoppable-home-sections';
import { MobileProductDownloads } from '@/components/mobile-product-downloads';
import type { ProductMobileDownloads } from '@/lib/mobile/store-qr-codes';
import { MOBILE_APP_PRODUCT_SLUG } from '@/content/unstoppable-product-slugs';
import {
  MARKETING_IMAGES_UNOPTIMIZED,
  USAGE_DASHBOARD_PLOT_SRC,
  marketingImageUnoptimized,
} from '@/content/marketing-assets';
import { WORK_FEATURE_COPY } from '@/content/unstoppable-work-features';
import type { HomeFeatureOverrides } from '@/components/unstoppable-home-sections';
import homeStyles from './unstoppable-home-sections.module.css';
import styles from './unstoppable-code-landing.module.css';

function landingFeatures(page: ProductPageDefinition): LandingFeature[] {
  const graphics: Readonly<
    Record<string, readonly ProductGraphicKind[] | undefined>
  > = PRODUCT_GRAPHICS;
  return productFeaturePanels(page).map(({ feature, sourceIndex }) => {
    const visual = graphics[page.slug]?.[sourceIndex];
    if (!visual)
      throw new Error(`Missing product graphic ${page.slug}[${sourceIndex}]`);
    return {
      id: `${page.slug}-${sourceIndex}`,
      visual,
      label: feature.label ?? feature.title,
      headline: feature.title,
      points: [feature.description],
      Icon: PluginsIcon,
      cta: feature.cta,
    };
  });
}

function ProductHero({
  heroDownload,
  mobileApps,
  mobileDownloads,
  page,
  demoUrl,
}: {
  demoUrl?: string | null;
  heroDownload?: MarketingDownloadConfig;
  mobileApps?: BrandWebMobileApps | null;
  mobileDownloads?: ProductMobileDownloads;
  page: ProductPageDefinition;
}): JSX.Element {
  const composerFirst =
    page.tone === 'work' && page.slug !== MOBILE_APP_PRODUCT_SLUG;
  const siteBuilder = page.slug === 'ai-site-builder';
  const prompts: readonly MarketingComposerPrompt[] = siteBuilder
    ? (page.composer?.examples ?? []).slice(0, 4).map((example) => ({
        title: example.title,
        placeholder: example.prompt,
      }))
    : WORK_PLUGIN_PROMPTS;
  return (
    <section
      className={`${styles.hero} ${styles.productHomepageHero} ${composerFirst ? styles.productHomepageHeroWithComposer : ''}`}
      data-testid="marketing-product-hero"
    >
      <div className={styles.heroIntro}>
        {page.heroLabel &&
          (page.heroPrimaryCta?.action === 'demo' && demoUrl ? (
            <a
              className={`${styles.staticAnnouncement} ${homeStyles.agencyPartnerLink} focus-ring`}
              data-testid="agency-partner-link"
              href={demoUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              {page.heroLabel} <span aria-hidden="true">&gt;</span>
            </a>
          ) : (
            <p className={styles.staticAnnouncement}>{page.heroLabel}</p>
          ))}
        <h1>
          <span>{page.title}</span>
        </h1>
      </div>
      <p className={styles.productComposerIntroCopy}>{page.subtitle}</p>
      {/* A brand without store listings keeps the regular download actions. */}
      {page.slug === MOBILE_APP_PRODUCT_SLUG &&
      mobileDownloads?.links.length ? (
        <MobileProductDownloads
          brandDisplayName={mobileDownloads.brandDisplayName}
          links={mobileDownloads.links}
        />
      ) : composerFirst ? (
        <div className={homeStyles.annotatedComposer}>
          <WorkStyleComposer
            initialPlaceholder={
              siteBuilder
                ? page.composer?.placeholder
                : 'Describe what you want your agent to do'
            }
            key={page.slug}
            showProviderStrip={false}
            submitAgent={siteBuilder ? page.composer?.agent : undefined}
            useCases={prompts}
            useCaseIcon={siteBuilder ? 'plugins' : undefined}
          />
          <MarketingComposerDownload
            heroDownload={heroDownload}
            mobileApps={mobileApps}
          />
        </div>
      ) : (
        <div className={homeStyles.productHeroActions}>
          <MarketingHeroActions
            demoUrl={
              page.heroPrimaryCta?.action === 'demo' ? demoUrl : undefined
            }
            heroDownload={heroDownload}
            mobileApps={mobileApps}
          />
          {page.heroNote && (
            <p
              className={homeStyles.productHeroNote}
              data-testid="product-hero-note"
            >
              {page.heroNote}
            </p>
          )}
          <HomeAgentProviders />
        </div>
      )}
    </section>
  );
}

/** One shared marketing template. Flags remain request-resolved, never defaulted. */
export function UnstoppableProductPage({
  nonce,
  defaultColorMode,
  heroDownload,
  mobileApps,
  mobileDownloads,
  page,
  pendingSession = false,
  signedIn = false,
  autoActivateSignups,
  productName = 'this workspace',
  demoUrl,
}: {
  nonce?: string;
  defaultColorMode?: 'light' | 'dark' | 'system';
  heroDownload?: MarketingDownloadConfig;
  mobileApps?: BrandWebMobileApps | null;
  /** Present only for the mobile product page; see `encodeStoreQrLinks`. */
  mobileDownloads?: ProductMobileDownloads;
  page: ProductPageDefinition;
  pendingSession?: boolean;
  signedIn?: boolean;
  productName?: string;
  demoUrl?: string | null;
  autoActivateSignups: boolean;
}): JSX.Element {
  const agencyDemo =
    page.heroPrimaryCta?.action === 'demo' ||
    page.longformStory?.finalCta.primaryAction === 'demo';
  const homepageBody = page.bodyVariant === 'homepage';
  const workflowScreenshot = page.slug === 'workflows';
  const screenshotSizes = workflowScreenshot
    ? '(max-width: 1128px) calc(91.333333vw - 43.84px), 987px'
    : '(max-width: 1248px) calc((100vw - 48px) * 0.88), 1056px';
  const features = landingFeatures(page);
  const homeFeatureOverrides: HomeFeatureOverrides | undefined =
    page.slug === 'teams' || page.slug === 'controls-and-governance'
      ? { memory: { graphic: 'shared-memory' } }
      : page.slug === 'browser-automations'
        ? { review: WORK_FEATURE_COPY.review }
        : undefined;
  const hasCustomFeatures = features.length > 0;
  const leadingHomeFeature =
    page.slug === 'bring-your-own-subscription' ? 'import' : undefined;
  const featureOrder =
    page.bodyVariant === 'tools-first'
      ? undefined
      : productHomeFeatureOrder(page);
  const faqs = productPageFaqs(page, productName);
  return (
    <div className={styles.root} data-testid="unstoppable-product-page">
      <LandingHeader
        autoActivateSignups={autoActivateSignups}
        heroDownload={heroDownload}
        mobileApps={mobileApps}
        pendingSession={pendingSession}
        signedIn={signedIn}
      />
      <main className={styles.productHomepageMain}>
        <ProductHero
          heroDownload={heroDownload}
          mobileApps={mobileApps}
          mobileDownloads={mobileDownloads}
          page={page}
          demoUrl={demoUrl}
        />
        {(page.slug === 'controls-and-governance' || workflowScreenshot) &&
        page.image &&
        page.imageWidth &&
        page.imageHeight &&
        page.imageAlt ? (
          <figure
            className={`${homeStyles.heroPanel} ${homeStyles.productPreview} ${homeStyles.productScreenshot}${workflowScreenshot ? ` ${homeStyles.workflowsScreenshot}` : ''}`}
            data-testid="home-hero-panel"
          >
            <div aria-hidden="true" className={homeStyles.heroPattern} />
            <div
              className={homeStyles.productScreenshotWindow}
              data-testid={
                workflowScreenshot
                  ? 'workflows-screenshot-window'
                  : 'usage-screenshot-window'
              }
            >
              <Image
                src={page.image}
                className={
                  workflowScreenshot
                    ? homeStyles.workflowsScreenshotImage
                    : undefined
                }
                width={page.imageWidth}
                height={page.imageHeight}
                alt={page.imageAlt}
                sizes={screenshotSizes}
                unoptimized={marketingImageUnoptimized(page.image)}
                data-testid="product-preview-image"
              />
              {page.slug === 'controls-and-governance' && (
                <Image
                  className={homeStyles.productScreenshotPlot}
                  src={USAGE_DASHBOARD_PLOT_SRC}
                  width={1372}
                  height={1146}
                  alt=""
                  aria-hidden="true"
                  sizes="(max-width: 1248px) calc((100vw - 48px) * 0.88), 1056px"
                  unoptimized={MARKETING_IMAGES_UNOPTIMIZED}
                  data-testid="usage-chart-preview"
                />
              )}
            </div>
          </figure>
        ) : (
          <HomeHeroPreview
            nonce={nonce}
            defaultColorMode={defaultColorMode}
            placement={homepageBody ? 'home' : 'product'}
          />
        )}
        <HomeFrontierSection />
        {hasCustomFeatures && (
          <FeatureShowcase
            productName={productName}
            features={features}
            heroDownload={heroDownload}
            mobileApps={mobileApps}
            instanceId="product"
            sectionHeading={page.featuresTitle}
            tone={page.tone ?? 'code'}
            leadingFeature={
              leadingHomeFeature ? (
                <OrderedHomeFeature
                  id={leadingHomeFeature}
                  visualSide="start"
                  heroDownload={heroDownload}
                  mobileApps={mobileApps}
                />
              ) : undefined
            }
          />
        )}
        <HomeFeatureSections
          heroDownload={heroDownload}
          mobileApps={mobileApps}
          featureOrder={
            leadingHomeFeature
              ? featureOrder?.filter((id) => id !== leadingHomeFeature)
              : featureOrder
          }
          leadingFeature={
            page.bodyVariant === 'tools-first' ? 'tools' : undefined
          }
          showHeading={!hasCustomFeatures}
          startIndex={features.length + (leadingHomeFeature ? 1 : 0)}
          overrides={homeFeatureOverrides}
        />
        <HomeCompareSection
          mode={page.tone ?? 'code'}
          productName={productName}
          heading={
            homepageBody
              ? `Compare ${productName} to other leading AI coding orchestrators`
              : undefined
          }
        />
        <HomeFaqSection
          productName={productName}
          items={faqs}
          title={page.longformStory?.faqTitle ?? 'FAQs'}
        />
        <HomeDevelopersSection
          heroDownload={heroDownload}
          mobileApps={mobileApps}
          demoUrl={agencyDemo ? demoUrl : undefined}
          headline={page.closingCta?.title}
        />
      </main>
      <LandingFooter tone="dark" />
    </div>
  );
}
