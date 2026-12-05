'use client';

import { useCallback, useEffect, useState, type JSX } from 'react';
import type {
  AnyProviderSourceFacts,
  ProviderChoiceRow,
} from '@canopy/app-state/provider-choice';
import { gatewayHostname } from '@canopy/protocol/model-gateway/discovery';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import { ProviderChoiceActionButton } from '@canopy/ui-app/providers';
import type { AiGatewaySummary } from '@canopy/ui-app/settings/ai-gateway/AiGatewayEntry';
import { useSettingsClient } from '@canopy/ui-app/settings/host';
import { Button } from '@canopy/ui-shared/components';
import { useGuestGate } from '@/components/guest-gate';

/**
 * The person's Personal AI gateway as a provider row on the web's inline
 * choosers (CAN-7502): the first-visit card, the first-run chooser under the
 * New Task composer, and the held-send and out-of-credits lists.
 */

/** The stored gateway's fields a summary reads. */
interface GatewayConfigFacts {
  readonly enabled: boolean;
  readonly baseUrl: string | null;
  readonly gatewayKind?: AiGatewayKind | null;
  readonly displayName?: string | null;
  readonly models: readonly unknown[];
}

/** The configured gateway, or `null` while it can't run a chat yet. */
export function gatewaySummaryOf(
  organizationId: string,
  config: GatewayConfigFacts | null,
): AiGatewaySummary | null {
  if (
    config === null ||
    !config.enabled ||
    config.baseUrl === null ||
    config.models.length === 0
  )
    return null;
  return {
    organizationId,
    name: config.displayName || gatewayHostname(config.baseUrl),
    baseUrl: config.baseUrl,
    ...(config.gatewayKind ? { gatewayKind: config.gatewayKind } : {}),
    modelCount: config.models.length,
  };
}

/**
 * The gateway's `set-up` row: Set up before it is configured, ready after.
 * A set-up list has no model to fit, so a configured gateway is ready.
 */
export function gatewaySetUpSourceFacts(
  summary: AiGatewaySummary | null,
): AnyProviderSourceFacts {
  return {
    source: 'gateway',
    connection:
      summary === null ? { kind: 'not-connected' } : { kind: 'ready' },
    connectable: true,
    runsTargetModel: false,
  };
}

/** A set-up list's gateway action: Set up, or Change once configured. */
export function GatewaySetUpAction({
  row,
  recommended,
  onOpen,
}: {
  readonly row: Pick<ProviderChoiceRow, 'action'>;
  readonly recommended: boolean;
  readonly onOpen: () => void;
}): JSX.Element {
  return row.action === 'set-up' ? (
    <ProviderChoiceActionButton
      source="gateway"
      action="set-up"
      recommended={recommended}
      onClick={onOpen}
    />
  ) : (
    <Button
      size="compact"
      variant="secondary"
      data-testid="provider-choice-action-gateway"
      onClick={onOpen}
    >
      Change
    </Button>
  );
}

export interface PersonalGatewaySetup {
  readonly organizationId: string;
  readonly summary: AiGatewaySummary | null;
}

/**
 * How long a list waits for the gateway read before it shows its other rows.
 * An answer after that still adds the gateway row.
 */
const GATEWAY_READ_WAIT_MS = 1500;

interface CachedSetup {
  readonly setup: PersonalGatewaySetup | null;
  /** Bumped by each save, so a read that began earlier can't replace it. */
  readonly generation: number;
}

/**
 * The last answer per signed-in account, so a list that remounts, as the
 * New Task view's does between its layouts, shows at once while it reads
 * again. Keyed by the account, never by the settings client: the web's
 * client is one module singleton that outlives a sign-out.
 */
const lastSetups = new Map<string, CachedSetup>();

interface GatewaySetupState {
  /** The account this state belongs to. */
  readonly accountKey: string | undefined;
  readonly setup: PersonalGatewaySetup | null;
  readonly settled: boolean;
}

function initialState(accountKey: string | undefined): GatewaySetupState {
  const cached =
    accountKey === undefined ? undefined : lastSetups.get(accountKey);
  return {
    accountKey,
    setup: cached?.setup ?? null,
    settled: cached !== undefined,
  };
}

/**
 * The Personal AI gateway's settings when its flag is on, read while
 * `active`: `null` while reading, and when the flag is off or the read
 * fails, so the gateway is then not offered. `settled` turns true when the
 * read answers or after a bounded wait, whichever is first. `saved` records
 * a save from the setup dialog, so the row names the gateway without
 * another read; before the read has answered there is no row to name.
 */
export function usePersonalGatewaySetup(active: boolean): {
  readonly setup: PersonalGatewaySetup | null;
  readonly settled: boolean;
  readonly saved: (config: GatewayConfigFacts) => void;
} {
  const settingsClient = useSettingsClient();
  const { accountKey } = useGuestGate();
  const [stored, setState] = useState(() => initialState(accountKey));
  // Another account starts from its own answer, never this one's.
  let state = stored;
  if (stored.accountKey !== accountKey) {
    state = initialState(accountKey);
    setState(state);
  }
  useEffect(() => {
    if (!active) return undefined;
    let cancelled = false;
    const generation =
      accountKey === undefined
        ? 0
        : (lastSetups.get(accountKey)?.generation ?? 0);
    const wait = setTimeout(
      () =>
        setState((current) =>
          current.accountKey === accountKey
            ? { ...current, settled: true }
            : current,
        ),
      GATEWAY_READ_WAIT_MS,
    );
    const answer = (next: PersonalGatewaySetup | null): void => {
      // A save since this read began already recorded something newer, in
      // the cache and on screen: this answer predates it.
      const stale =
        accountKey !== undefined &&
        (lastSetups.get(accountKey)?.generation ?? 0) !== generation;
      // A late answer still reaches the next mount.
      if (!stale && accountKey !== undefined)
        lastSetups.set(accountKey, { setup: next, generation });
      if (cancelled) return;
      clearTimeout(wait);
      if (stale) return;
      setState({ accountKey, setup: next, settled: true });
    };
    void settingsClient
      .read('settings.pageData', {
        route: { scope: 'account', page: 'ai-gateway' },
      })
      .then(
        (page) => {
          if (page.kind !== 'account.ai-gateway') {
            answer(null);
            return;
          }
          const { organizationId, gateway, gatewayKind } = page.data;
          answer({
            organizationId,
            summary: gatewaySummaryOf(
              organizationId,
              gateway && { ...gateway, gatewayKind },
            ),
          });
        },
        // Flag off, or no Personal organization: no gateway row.
        () => answer(null),
      );
    return (): void => {
      cancelled = true;
      clearTimeout(wait);
    };
  }, [accountKey, active, settingsClient]);
  const { setup } = state;
  const saved = useCallback(
    (config: GatewayConfigFacts): void => {
      if (setup === null) return;
      const next: PersonalGatewaySetup = {
        organizationId: setup.organizationId,
        summary: gatewaySummaryOf(setup.organizationId, config),
      };
      if (accountKey !== undefined)
        lastSetups.set(accountKey, {
          setup: next,
          generation: (lastSetups.get(accountKey)?.generation ?? 0) + 1,
        });
      setState({ accountKey, setup: next, settled: true });
    },
    [accountKey, setup],
  );
  return { setup, settled: state.settled, saved };
}
