import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

const QR_WIDTH_PX = 320;

interface EncodedQr {
  value: string;
  dataUrl: string;
}

export function useQrCodeDataUrl(value: string | null): string | null {
  const [encoded, setEncoded] = useState<EncodedQr | null>(null);

  useEffect(() => {
    if (value === null) return;
    let cancelled = false;
    QRCode.toDataURL(value, { margin: 4, width: QR_WIDTH_PX })
      .then((dataUrl: string) => {
        if (!cancelled) setEncoded({ value, dataUrl });
      })
      .catch(() => {
        if (!cancelled) setEncoded(null);
      });
    return (): void => {
      cancelled = true;
    };
  }, [value]);

  return encoded !== null && encoded.value === value ? encoded.dataUrl : null;
}
