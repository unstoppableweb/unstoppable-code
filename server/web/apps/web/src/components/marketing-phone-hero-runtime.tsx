'use client';

import { useEffect } from 'react';
import { applyPhoneHero } from '@/lib/marketing-phone-hero';
import { PHONE_HERO_ASSETS } from '@/lib/marketing-phone-hero-assets';

/** Prepaint owns the first source; this island owns later layout/theme changes. */
export function PhoneHeroRuntime(): null {
  useEffect(() => {
    let current = true;
    const update = (): void => {
      if (current)
        applyPhoneHero(
          document.getElementById('marketing-phone-hero'),
          PHONE_HERO_ASSETS,
        );
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
    const appearance = window.matchMedia?.('(prefers-color-scheme: dark)');
    appearance?.addEventListener('change', update);
    window.addEventListener('resize', update, { passive: true });
    void document.fonts?.ready.then(update, () => {});
    return () => {
      current = false;
      observer.disconnect();
      appearance?.removeEventListener('change', update);
      window.removeEventListener('resize', update);
    };
  }, []);
  return null;
}
