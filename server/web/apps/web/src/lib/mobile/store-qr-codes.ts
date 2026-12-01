import 'server-only';
import QRCode from 'qrcode';
import type { BrandWebMobileApps } from '@canopy/protocol/brand';
import type { MobileAppStoreLink } from '@canopy/ui-shared/components/StoreBadgeLink';
import type { MobileAppQrLink } from '@canopy/ui-shared/components/MobileAppQrPromo';
import { mobileStoreLinksFor } from '@/lib/mobile/store-links';
import { MOBILE_APP_PRODUCT_SLUG } from '@/content/unstoppable-product-slugs';

/**
 * Store listings are per brand and change only with a deploy, so one encode
 * per URL serves every request. Failures are not cached: the next request
 * retries, and until then the store badge stays the click path.
 */
const encodedByUrl = new Map<string, Promise<string>>();

/**
 * SVG rather than PNG: the URI is sent twice (HTML and the client component's
 * RSC props), and URL-encoded SVG gzips to about half the PNG's bytes while
 * staying sharp at any DPR. The white tile background is part of the SVG.
 */
async function encodeSvgDataUri(url: string): Promise<string> {
  const svg = await QRCode.toString(url, {
    type: 'svg',
    margin: 4,
    width: 288,
  });
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function encode(url: string): Promise<string> {
  const cached = encodedByUrl.get(url);
  if (cached) return cached;
  const pending = encodeSvgDataUri(url);
  encodedByUrl.set(url, pending);
  pending.catch(() => encodedByUrl.delete(url));
  return pending;
}

/**
 * QR data URIs for the mobile product hero, encoded on the server so the tiles
 * arrive in the first HTML. Encoding in the browser shipped the encoder to
 * every visitor (including phones, where the tiles are hidden) and inserted
 * each tile after hydration, shifting the above-the-fold hero.
 */
export async function encodeStoreQrLinks(
  links: readonly MobileAppStoreLink[],
): Promise<MobileAppQrLink[]> {
  return Promise.all(
    links.map(async (link): Promise<MobileAppQrLink> => {
      try {
        return { ...link, qrSrc: await encode(link.url) };
      } catch {
        return link;
      }
    }),
  );
}

/** Server-encoded store codes for the mobile product hero. */
export type ProductMobileDownloads = {
  readonly brandDisplayName: string;
  readonly links: readonly MobileAppQrLink[];
};

/**
 * The mobile product hero's store codes, shared by both product route shapes
 * (`/products/<slug>` and the flat `/<slug>` compatibility routes). Every other
 * product page renders no codes and pays no encoding cost.
 */
export async function resolveProductMobileDownloads(
  page: { readonly slug: string },
  brand: {
    readonly displayName: string;
    readonly web: { readonly mobileApps?: BrandWebMobileApps | null };
  },
): Promise<ProductMobileDownloads | undefined> {
  if (page.slug !== MOBILE_APP_PRODUCT_SLUG) return undefined;
  return {
    brandDisplayName: brand.displayName,
    links: await encodeStoreQrLinks(mobileStoreLinksFor(brand.web.mobileApps)),
  };
}
