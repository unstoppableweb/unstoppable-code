import { useEffect, useState } from 'react';

export interface CanopyLegalUrls {
  termsUrl: string | null;
  privacyUrl: string | null;
}

export function useCanopyLegalUrls(): CanopyLegalUrls {
  const [urls, setUrls] = useState<CanopyLegalUrls>({
    termsUrl: null,
    privacyUrl: null,
  });

  useEffect(() => {
    let cancelled = false;
    void window.api
      .getCanopyCloudBaseUrl()
      .then((base) => {
        if (cancelled || !base) {
          return;
        }
        const trimmed = base.replace(/\/+$/, '');
        setUrls({
          termsUrl: `${trimmed}/terms`,
          privacyUrl: `${trimmed}/privacy`,
        });
      })
      .catch(() => {});
    return (): void => {
      cancelled = true;
    };
  }, []);

  return urls;
}
