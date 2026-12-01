import * as React from 'react';
import type { ComponentType } from 'react';
import { Button } from '@canopy/ui-shared/primitives/Button';
import { ErrorBanner } from '@canopy/ui-shared/primitives/StatusBlocks';
import { ToggleSwitch } from '@canopy/ui-shared/primitives/ToggleSwitch';
import { SettingsRowsRow } from '@canopy/ui-shared/components/settings/SettingsRows';
import { useCookieConsent } from '@/components/cookie-consent-provider';
import type { CookiePreferencesFormHost } from '@/components/cookie-preferences-form-factory';
import { COOKIE_PREFERENCES_MODULE_HREF } from './generated-cookie-preferences-asset';
interface PreferencesModule {
  createCookiePreferencesForm: (
    host: CookiePreferencesFormHost,
  ) => ComponentType;
}
function isPreferencesModule(value: unknown): value is PreferencesModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    'createCookiePreferencesForm' in value &&
    typeof value.createCookiePreferencesForm === 'function'
  );
}
async function importModule(href: string): Promise<unknown> {
  return import(/* webpackIgnore: true */ /* turbopackIgnore: true */ href);
}
/** Each failed attempt gets a fresh native module URL; successful loads remain shared. */
export function createCookiePreferencesModuleLoader(
  importModuleImpl: (href: string) => Promise<unknown> = importModule,
): () => Promise<ComponentType> {
  let pending: Promise<ComponentType> | null = null;
  let attempt = 0;
  return (): Promise<ComponentType> => {
    if (pending) return pending;
    let deadline: number | undefined;
    const expired = new Promise<never>((_, reject) => {
      deadline = window.setTimeout(
        () => reject(new Error('Preferences module timed out')),
        10000,
      );
    });
    const href = COOKIE_PREFERENCES_MODULE_HREF + '?attempt=' + attempt;
    pending = Promise.race([importModuleImpl(href), expired])
      .then((module) => {
        if (!isPreferencesModule(module))
          throw new Error('Invalid preferences module');
        return module.createCookiePreferencesForm({
          React,
          Button,
          ErrorBanner,
          ToggleSwitch,
          SettingsRowsRow,
          useCookieConsent,
        });
      })
      .catch((error: unknown) => {
        pending = null;
        attempt++;
        throw error;
      })
      .finally(() => {
        window.clearTimeout(deadline);
      });
    return pending;
  };
}
export const loadCookiePreferencesForm: () => Promise<ComponentType> =
  createCookiePreferencesModuleLoader();
