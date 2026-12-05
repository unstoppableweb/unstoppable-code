import 'server-only';
import QRCode from 'qrcode';
import type {
  BrandWebMobileApps,
  WebBrandRuntime,
} from '@canopy/protocol/brand';
import type { MobileAppStoreLink } from '@canopy/ui-shared/components/StoreBadgeLink';
import type { MobileAppQrLink } from '@canopy/ui-shared/components/MobileAppQrPromo';
import { mobileStoreLinksFor } from '@/lib/mobile/store-links';
import { storeShortLinkUrl } from '@/lib/mobile/store-short-links';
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

/**
 * A QR code's dark modules, for a page that draws the code itself: `size`
 * modules a side, and `modules` row by row, `1` for dark and `0` for light.
 */
export interface StoreQrMatrix {
  readonly size: number;
  readonly modules: string;
}

/** A store listing on the download page, with the code its row shows. */
export interface DownloadStoreCode {
  readonly store: MobileAppStoreLink['store'];
  /** The store listing itself, for the row's link. */
  readonly url: string;
  /** The code for the listing's short link, or null if encoding failed. */
  readonly qr: StoreQrMatrix | null;
}

const matrixByUrl = new Map<string, StoreQrMatrix>();

/**
 * Encodes `url` at error correction Q (25%): with the short links, both codes
 * are 29 modules a side, and a decode harness read every one at 1x, 1.5x and
 * 2x with the centred logo's 7-module clearing (Daniil, 2026-12-02; M at 25
 * modules failed for `/ios`). One encode per URL serves every request.
 */
function encodeMatrix(url: string): StoreQrMatrix {
  const cached = matrixByUrl.get(url);
  if (cached) return cached;
  const { modules } = QRCode.create(url, { errorCorrectionLevel: 'Q' });
  let bits = '';
  for (let y = 0; y < modules.size; y += 1) {
    for (let x = 0; x < modules.size; x += 1) {
      bits += modules.get(y, x) ? '1' : '0';
    }
  }
  const matrix = { size: modules.size, modules: bits };
  matrixByUrl.set(url, matrix);
  return matrix;
}

/**
 * The download page's store rows, with each listing's code encoded here on
 * the server, so the encoder never ships to the browser. A code carries the
 * brand's short link (`/ios`, `/android`) when it has a marketing origin,
 * and the listing's own address otherwise. A failed encode drops only the
 * code; the store row stays.
 */
export function resolveDownloadStoreCodes(
  brand: Pick<WebBrandRuntime, 'web'>,
): DownloadStoreCode[] {
  return mobileStoreLinksFor(brand.web.mobileApps).map((link) => {
    const target = storeShortLinkUrl(brand, link.store) ?? link.url;
    let qr: StoreQrMatrix | null = null;
    try {
      qr = encodeMatrix(target);
    } catch {
      qr = null;
    }
    return { store: link.store, url: link.url, qr };
  });
}
