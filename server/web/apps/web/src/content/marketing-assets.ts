/**
 * Whether marketing artwork skips the image optimizer, so the browser loads it
 * from the bucket and the server never fetches it (CAN-7965). Baked in by
 * `next build`; the public self-host build sets it. Every `<Image>` whose
 * source is a bucket constant below passes this as `unoptimized`, or
 * `marketingImageUnoptimized(src)` when the source is not always the bucket.
 */
export const MARKETING_IMAGES_UNOPTIMIZED =
  process.env.NEXT_PUBLIC_CANOPY_MARKETING_IMAGES_UNOPTIMIZED === 'true';

/** Public, content-hashed artwork uploaded to the existing GCP homepage folder. */
const HOMEPAGE_ASSET_BASE =
  'https://storage.googleapis.com/unstoppable-client-assets/images/homepage';

/**
 * The `unoptimized` value for an `<Image>` whose source may or may not be
 * bucket artwork: true only for bucket sources under the switch above, so
 * same-origin images keep going through the optimizer.
 */
export function marketingImageUnoptimized(src: string): boolean {
  return (
    MARKETING_IMAGES_UNOPTIMIZED && src.startsWith(`${HOMEPAGE_ASSET_BASE}/`)
  );
}

export const MARKETING_INTEGRATION_ASSETS = {
  drive: `${HOMEPAGE_ASSET_BASE}/google-drive-00aad4f42983.svg`,
  gmail: `${HOMEPAGE_ASSET_BASE}/gmail-0d0ecbd4adbb.svg`,
  linear: `${HOMEPAGE_ASSET_BASE}/linear-logo-e683e95a5eb9.svg`,
  notion: `${HOMEPAGE_ASSET_BASE}/made-for-notion-27f10ff3abb9.svg`,
  jira: `${HOMEPAGE_ASSET_BASE}/jira-attribution-47bce60824ac.svg`,
} as const;

export const MOBILE_MERGE_PREVIEW_SRC = `${HOMEPAGE_ASSET_BASE}/mobile-merge-128a4c61b0e0.png`;

export const USAGE_DASHBOARD_PREVIEW_SRC = `${HOMEPAGE_ASSET_BASE}/usage-dashboard-d187d5a48871.png`;
/** Illustrative chart only; keep original-resolution text outside the clipped plot. */
export const USAGE_DASHBOARD_PLOT_SRC = `${HOMEPAGE_ASSET_BASE}/usage-dashboard-plot-8bd12eb3afb0.png`;

export const WORKFLOWS_PREVIEW_SRC = `${HOMEPAGE_ASSET_BASE}/workflows-5375aa37a876.png`;
