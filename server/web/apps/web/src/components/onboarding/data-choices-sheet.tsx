'use client';

import { useLayoutEffect, useMemo, useState, type JSX } from 'react';
import {
  DataChoicesCard,
  type UsageDataRow,
} from '@canopy/ui-shared/components';
import { Button } from '@canopy/ui-shared/primitives/Button';
import { OverlayScrollArea } from '@canopy/ui-shared/primitives/OverlayScrollArea';
import { ErrorBanner } from '@canopy/ui-shared/primitives/StatusBlocks';
import { Surface } from '@canopy/ui-shared/primitives/Surface';
import { useCookieConsent } from '@/components/cookie-consent-provider';
import {
  CONSENT_CATEGORY_COPY,
  type ConsentCategory,
} from '@/lib/cookie-consent/config';
import type {
  ConsentChoices,
  CookiePreferences,
} from '@/lib/cookie-consent/preferences';
import { fetchBackendUrl } from '@/lib/backend-api/base';

const ID_PREFIX = 'data-choices-sheet';
const USAGE_DESCRIPTION_WITH_REPLAY =
  'Which features you use, plus session recordings with your content hidden. Never your chats.';
const USAGE_DESCRIPTION = 'Which features you use. Never your chats.';
const FOOTNOTE =
  'You choose what you share. Change it anytime in Cookie preferences.';
const SAVE_LABEL = 'Save choices';
const SAVE_ERROR = 'We couldn’t save your preferences. Please try again.';
const DATA_CHOICES_STEP_PATH = '/v1/account/onboarding/data-choices';

type SheetValue = Readonly<Record<ConsentCategory, boolean>>;

function categoryRow(category: ConsentCategory): UsageDataRow<ConsentCategory> {
  return {
    key: category,
    label: CONSENT_CATEGORY_COPY[category].label,
    description: CONSENT_CATEGORY_COPY[category].description,
  };
}

/**
 * Pre-checks usage analytics when it was never asked (no decision, or a
 * cookie that predates the category) and recordings when there is no
 * decision; marketing stays off unless already allowed.
 */
function seedValue(preferences: CookiePreferences | null): SheetValue {
  return {
    usageAnalytics: preferences?.usageAnalytics ?? true,
    sessionRecordings: preferences?.sessionRecordings ?? true,
    marketing: preferences?.marketing ?? false,
  };
}

/**
 * The one-time "What you share" sheet for signed-in accounts. Client only (it
 * seeds from the browser cookie) and mounted by `AppShell`. It floats over the
 * bottom edge like the cookie banner rather than taking space from the frame,
 * so showing and saving it never shifts the page layout. Only the card takes
 * pointer input; the strip around it passes clicks through to the page.
 * No close button: "Save choices" with everything off is how to decline.
 */
export function DataChoicesSheet(): JSX.Element | null {
  const {
    preferences,
    status,
    savePreferences,
    sessionReplayConfigured,
    marketingConfigured,
    setDataChoicesPending,
    // Saved in this document (held by the provider, which outlives client
    // navigations): a remount must not ask again. A failed step write
    // therefore shows the sheet on the next landing, seeded from the cookie.
    dataChoicesSaved: saved,
    markDataChoicesSaved,
  } = useCookieConsent();
  const [value, setValue] = useState<SheetValue>(() => seedValue(preferences));
  // A decision saved while the sheet is up (Cookie preferences, another tab)
  // is newer than its switches: re-seed so "Save choices" never writes stale
  // values over it.
  const [seededAt, setSeededAt] = useState(preferences?.updatedAt);
  if (preferences?.updatedAt !== seededAt) {
    setSeededAt(preferences?.updatedAt);
    setValue(seedValue(preferences));
  }
  const [expanded, setExpanded] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);

  // Layout effect so the cookie banner never paints alongside the sheet.
  useLayoutEffect((): (() => void) | undefined => {
    if (saved) return undefined;
    setDataChoicesPending(true);
    return (): void => setDataChoicesPending(false);
  }, [saved, setDataChoicesPending]);

  const rows = useMemo<readonly UsageDataRow<ConsentCategory>[]>(
    () => [
      {
        ...categoryRow('usageAnalytics'),
        ...(sessionReplayConfigured
          ? { children: [categoryRow('sessionRecordings')] }
          : {}),
      },
    ],
    [sessionReplayConfigured],
  );
  const extraRows = useMemo<readonly UsageDataRow<ConsentCategory>[]>(
    () => (marketingConfigured ? [categoryRow('marketing')] : []),
    [marketingConfigured],
  );

  if (saved) return null;

  const busy = status === 'saving' || status === 'reloading';

  const save = (): void => {
    // A category without a row here keeps its stored choice, or off with no
    // decision: the sheet never turns on something it did not show.
    const choices: ConsentChoices = {
      usageAnalytics: value.usageAnalytics,
      sessionRecordings: sessionReplayConfigured
        ? value.usageAnalytics && value.sessionRecordings
        : (preferences?.sessionRecordings ?? false),
      marketing: marketingConfigured
        ? value.marketing
        : (preferences?.marketing ?? false),
    };
    const result = savePreferences(choices);
    if (!result.ok) {
      setSaveFailed(true);
      return;
    }
    setSaveFailed(false);
    markDataChoicesSaved();
    // `keepalive`: saving can schedule the marketing-shutdown reload. A failed
    // write only means the sheet returns on the next landing.
    void fetchBackendUrl(DATA_CHOICES_STEP_PATH, {
      method: 'POST',
      keepalive: true,
    }).catch(() => undefined);
  };

  return (
    <div
      data-testid="data-choices-sheet"
      className="pointer-events-none fixed inset-x-0 bottom-0 z-40 px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-3 sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]"
    >
      <Surface
        variant="elevated"
        corner="16"
        padding="compact"
        gap="item"
        className="pointer-events-auto mx-auto w-full max-w-xl"
      >
        <OverlayScrollArea className="max-h-[45dvh]">
          <DataChoicesCard
            rows={rows}
            usageDescription={
              sessionReplayConfigured
                ? USAGE_DESCRIPTION_WITH_REPLAY
                : USAGE_DESCRIPTION
            }
            extraRows={extraRows}
            value={value}
            onChange={(next): void => setValue(next)}
            expanded={expanded}
            onExpandedChange={setExpanded}
            footnote={FOOTNOTE}
            disabled={busy}
            idPrefix={ID_PREFIX}
          />
        </OverlayScrollArea>
        {saveFailed ? (
          <ErrorBanner
            errorSource="data-choices-sheet-save"
            className=""
            error={SAVE_ERROR}
            testId="data-choices-sheet-error"
          />
        ) : null}
        <div className="flex justify-end">
          <Button
            type="button"
            variant="primary"
            size="md"
            disabled={busy}
            data-testid="data-choices-sheet-save"
            onClick={save}
          >
            {SAVE_LABEL}
          </Button>
        </div>
      </Surface>
    </div>
  );
}
