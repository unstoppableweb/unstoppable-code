'use client';

import {
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type JSX,
} from 'react';
import { Button } from '@canopy/ui-shared/primitives/Button';
import { useCookieConsent } from './cookie-consent-provider';
import { loadCookiePreferencesForm } from '@/lib/cookie-preferences-module';

/** The dialog shell owns focus throughout loading, failure and retry. */
export function CookiePreferencesLoader(): JSX.Element {
  const { closePreferences } = useCookieConsent();
  const [Form, setForm] = useState<ComponentType | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retryRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let current = true;
    void loadCookiePreferencesForm().then(
      (component) => {
        if (current) setForm(() => component);
      },
      () => {
        if (current) setFailed(true);
      },
    );
    return () => {
      current = false;
    };
  }, [attempt]);
  useEffect(() => {
    if (failed) retryRef.current?.focus();
  }, [failed]);
  if (Form) return <Form />;
  return (
    <div className="flex flex-col gap-4 px-6 pb-6 pt-4">
      <p role={failed ? 'alert' : 'status'} className="text-s fg-secondary">
        {failed
          ? 'Preferences could not load. Try again.'
          : 'Loading preferences…'}
      </p>
      <div className="flex justify-end gap-2">
        <Button variant="secondary" size="md" onClick={closePreferences}>
          Cancel
        </Button>
        {failed && (
          <Button
            ref={retryRef}
            variant="primary"
            size="md"
            onClick={() => {
              setFailed(false);
              setAttempt((value) => value + 1);
            }}
          >
            Try again
          </Button>
        )}
      </div>
    </div>
  );
}
