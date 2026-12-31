import { useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import type { QrMatrix } from '@canopy/ui-shared/components/StyledQrCode';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  MobileAppStore,
  MobileAppStoreLink,
} from '@canopy/ui-shared/components/StoreBadgeLink';

export type StoreQrCodes = Partial<Record<MobileAppStore, string>>;

const QR_WIDTH_PX = 288;

export function useStoreQrCodes(
  links: readonly MobileAppStoreLink[],
  enabled: boolean,
): StoreQrCodes {
  const [codes, setCodes] = useState<StoreQrCodes>({});
  const linkKey = links.map((link) => `${link.store}:${link.url}`).join('|');

  useEffect(() => {
    if (!enabled || links.length === 0) {
      return;
    }
    let cancelled = false;
    void (async (): Promise<void> => {
      const entries = await Promise.all(
        links.map(async (link): Promise<[MobileAppStore, string] | null> => {
          try {
            const dataUrl = await QRCode.toDataURL(link.url, {
              margin: 4,
              width: QR_WIDTH_PX,
            });
            return [link.store, dataUrl];
          } catch {
            return null;
          }
        }),
      );
      if (cancelled) {
        return;
      }
      const next: StoreQrCodes = {};
      for (const entry of entries) {
        if (entry !== null) {
          next[entry[0]] = entry[1];
        }
      }
      setCodes(next);
    })();
    return (): void => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, linkKey]);

  return codes;
}

export function useQrMatrix(url: string | null): QrMatrix | undefined {
  return useMemo((): QrMatrix | undefined => {
    if (url === null) {
      return undefined;
    }
    try {
      const { modules } = QRCode.create(url, { errorCorrectionLevel: 'Q' });
      let bits = '';
      for (let y = 0; y < modules.size; y += 1) {
        for (let x = 0; x < modules.size; x += 1) {
          bits += modules.get(y, x) ? '1' : '0';
        }
      }
      return { size: modules.size, modules: bits };
    } catch (error: unknown) {
      reportClientAppError(error);
      return undefined;
    }
  }, [url]);
}
