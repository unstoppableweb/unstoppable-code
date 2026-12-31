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

const encodedByUrl = new Map<string, Promise<string>>();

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

export type ProductMobileDownloads = {
  readonly brandDisplayName: string;
  readonly links: readonly MobileAppQrLink[];
};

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

export interface StoreQrMatrix {
  readonly size: number;
  readonly modules: string;
}

export interface DownloadStoreCode {
  readonly store: MobileAppStoreLink['store'];
  readonly url: string;
  readonly qr: StoreQrMatrix | null;
}

const matrixByUrl = new Map<string, StoreQrMatrix>();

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
