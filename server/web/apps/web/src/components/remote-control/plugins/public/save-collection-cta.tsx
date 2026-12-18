'use client';

import { useState, useTransition, type JSX } from 'react';
import type { SaveSharedCollectionActionResult } from '@/lib/marketplace/collection-actions';
import { useTwoFactorReload } from '@/hooks/use-two-factor-reload';
import { ControlButton, ErrorBanner } from '@canopy/ui-shared/components';

export function SaveCollectionCta({
  save,
}: {
  save: () => Promise<SaveSharedCollectionActionResult>;
}): JSX.Element {
  const [pending, startTransition] = useTransition();
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reloadForTwoFactor = useTwoFactorReload();
  return (
    <div className="flex flex-col gap-2">
      <ControlButton
        type="button"
        data-testid="save-collection-cta"
        presentation="share-lander-secondary"
        className="self-start"
        disabled={pending || saved}
        onClick={() => {
          setError(null);
          startTransition(async () => {
            try {
              const result = await save();
              if (result.ok) setSaved(true);
              // A pending two-factor proof (CAN-10454): verify first.
              else if (result.twoFactorRequired === true) reloadForTwoFactor();
              else setError(result.error ?? "Couldn't save this collection.");
            } catch {
              setError("Couldn't save this collection.");
            }
          });
        }}
      >
        {saved
          ? 'Saved to your collections'
          : pending
            ? 'Saving…'
            : 'Save a copy'}
      </ControlButton>
      {saved && (
        <p role="status" className="text-s fg-secondary">
          Find your copy in your Personal collections.
        </p>
      )}
      <ErrorBanner
        errorSource="save-collection-cta"
        className=""
        error={error}
      />
    </div>
  );
}
