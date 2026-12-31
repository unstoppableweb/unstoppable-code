// ---------------------------------------------------------------------------
// The Bots the member's organization suggests (CAN-9817).
//
// Desktop main reads the selected organization's suggestions from
// `core.catalog.organizationDefaults.get` and keeps them in memory, per
// account and organization, for the Bots list (CAN-9818). A suggestion is
// display only: nothing here writes the Bots registry, starts a run or
// installs anything; a member adds the Bot through the shared-Bot Add dialog.
// When the organization turns a suggestion off or stops sharing the Bot, the
// next read leaves it out and listeners are told. The read also carries the
// member's own hides (CAN-9818); `suggested-bots-host.ts` narrows the list
// for the Bots list.
// ---------------------------------------------------------------------------

import { CanopyClientError } from '@canopy/core-client';
import { CanopyTransportError } from '@canopy/core-transport';
import {
  NO_ORGANIZATION_SUGGESTED_BOTS,
  parseHiddenSuggestedBotIds,
  parseOrganizationSuggestedBots,
  type OrganizationSuggestedBotsView,
} from '@canopy/desktop-shared/lib/organization-capabilities';
import type {
  CanopyErrorPayload,
  CatalogOrganizationDefaultsGetResult,
} from '@canopy/protocol/canopy-core';
import type { OrganizationCapabilityRead } from './web-core-calls';

/** How long a read list is served before the next list reads it again. */
export const SUGGESTED_BOTS_FRESH_FOR_MS = 60_000;

export interface SuggestedBotsContext {
  /** The signed-in account; null when signed out. */
  readonly accountId: string | null;
  /** The organization the window scopes to; null for none. */
  readonly organizationId: string | null;
  readonly organizationName: string | null;
}

export interface OrganizationSuggestedBotsService {
  /** The selected organization's suggestions, read again when stale. */
  list(): Promise<OrganizationSuggestedBotsView>;
  /** Reads the suggestions again when `organizationId` is the selected one. */
  refreshOrganization(organizationId: string): Promise<void>;
}

/** The account and organization a read, answer or cache entry belongs to. */
const keyOf = (context: SuggestedBotsContext): string | null =>
  context.accountId === null || context.organizationId === null
    ? null
    : `${context.accountId}\0${context.organizationId}`;

const sameView = (
  a: OrganizationSuggestedBotsView,
  b: OrganizationSuggestedBotsView,
): boolean => JSON.stringify(a) === JSON.stringify(b);

/** A view with the account, organization and save generation it was read for. */
interface KeyedView {
  readonly key: string;
  readonly generation: number;
  readonly view: OrganizationSuggestedBotsView;
}

/**
 * Rule 2: the web core refusing the credential (401, `unauthenticated`) or the
 * membership (403 `permission_denied`, or `not_found`) is final, whichever
 * layer raised it: the client on a call, or the transport while the
 * connection opens. Like a `refused` answer it ends whatever was kept.
 */
const ACCESS_REFUSALS: ReadonlySet<string> = new Set([
  'unauthenticated',
  'permission_denied',
  'not_found',
]);

function payloadOf(error: unknown): CanopyErrorPayload | null {
  if (error instanceof CanopyClientError) return error.payload;
  if (error instanceof CanopyTransportError) return error.payload;
  return null;
}

/** What one read means, classified once (rule 2). */
type ReadOutcome =
  | {
      readonly kind: 'ok';
      readonly value: CatalogOrganizationDefaultsGetResult;
    }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'transient'; readonly error: unknown };

async function classifyRead(
  read: () => Promise<
    OrganizationCapabilityRead<CatalogOrganizationDefaultsGetResult>
  >,
): Promise<ReadOutcome> {
  try {
    return await read();
  } catch (error) {
    const kind = payloadOf(error)?.kind;
    return kind !== undefined && ACCESS_REFUSALS.has(kind)
      ? { kind: 'refused' }
      : { kind: 'transient', error };
  }
}

/** How many times `list()` reads again when the selection or a save changed meanwhile. */
const LIST_ATTEMPTS = 2;

export function createOrganizationSuggestedBotsService(deps: {
  read(
    organizationId: string,
  ): Promise<OrganizationCapabilityRead<CatalogOrganizationDefaultsGetResult>>;
  context(): Promise<SuggestedBotsContext>;
  /** Told of a changed list for the account and organization it names. */
  onChanged(view: OrganizationSuggestedBotsView): void;
  now?: () => number;
}): OrganizationSuggestedBotsService {
  const now = deps.now ?? Date.now;
  /**
   * Bumped by every save-driven refresh. A read started before the bump is
   * never cached, and a cache entry from before it is never served as fresh.
   */
  let generation = 0;
  const views = new Map<
    string,
    {
      readonly at: number;
      readonly generation: number;
      readonly view: OrganizationSuggestedBotsView;
    }
  >();
  /** One read per account and organization and generation; callers share it. */
  const inFlight = new Map<
    string,
    { readonly generation: number; readonly read: Promise<KeyedView> }
  >();

  /**
   * Rule 1: the one place an answer changes shared state (the kept list and
   * what listeners are told). Called synchronously right after the answer's
   * context check resolves, with no await between the check and the write.
   * An answer read before the latest save changes nothing. An answer for an
   * account or organization no longer selected is neither kept nor told,
   * except that a refusal still ends that pair's kept list unless a newer
   * one replaced it. Returns whether the answer was kept.
   */
  function commit(
    key: string,
    startedAt: number,
    current: boolean,
    view: OrganizationSuggestedBotsView,
    refusal: boolean,
  ): boolean {
    if (startedAt !== generation) return false;
    const cached = views.get(key);
    if (!current) {
      if (refusal && !(cached && cached.generation > startedAt))
        views.delete(key);
      return false;
    }
    views.set(key, { at: now(), generation: startedAt, view });
    if (!cached || !sameView(cached.view, view)) deps.onChanged(view);
    return true;
  }

  async function readFor(
    context: SuggestedBotsContext & {
      readonly accountId: string;
      readonly organizationId: string;
    },
    key: string,
    startedAt: number,
  ): Promise<KeyedView> {
    const outcome = await classifyRead(() => deps.read(context.organizationId));
    if (outcome.kind === 'transient') {
      // A transient failure keeps the list last kept for this same account
      // and organization, labelled with the generation it was kept at, so
      // `list()` hands it out only while no save replaced it.
      const kept = views.get(key);
      if (kept) return { key, generation: kept.generation, view: kept.view };
      throw outcome.error;
    }
    const view: OrganizationSuggestedBotsView = {
      accountId: context.accountId,
      organizationId: context.organizationId,
      organizationName: context.organizationName,
      revision: outcome.kind === 'ok' ? outcome.value.revision : 0,
      // An older web (`unavailable`) or lost access (`refused`) suggests
      // nothing; a refusal kept as the empty list ends what was kept before.
      bots:
        outcome.kind === 'ok'
          ? parseOrganizationSuggestedBots(outcome.value.suggestedBots?.items)
          : [],
      // The reader's own hides (CAN-9818); the Bots list applies them
      // through `memberSuggestedBots`.
      hiddenBotIds:
        outcome.kind === 'ok'
          ? parseHiddenSuggestedBotIds(
              outcome.value.suggestedBots?.hiddenBotIds,
            )
          : [],
    };
    const current = keyOf(await deps.context()) === key;
    commit(key, startedAt, current, view, outcome.kind === 'refused');
    return { key, generation: startedAt, view };
  }

  function refresh(
    context: SuggestedBotsContext,
    key: string,
  ): Promise<KeyedView> {
    const { accountId, organizationId } = context;
    if (accountId === null || organizationId === null)
      return Promise.reject(new Error('No organization is selected.'));
    const running = inFlight.get(key);
    // A read started before the latest save is not reused.
    if (running && running.generation === generation) return running.read;
    const startedAt = generation;
    const read = readFor(
      { ...context, accountId, organizationId },
      key,
      startedAt,
    ).finally(() => {
      if (inFlight.get(key)?.read === read) inFlight.delete(key);
    });
    inFlight.set(key, { generation: startedAt, read });
    return read;
  }

  return {
    async list() {
      for (let attempt = 0; attempt < LIST_ATTEMPTS; attempt += 1) {
        const context = await deps.context();
        const key = keyOf(context);
        if (key === null) return NO_ORGANIZATION_SUGGESTED_BOTS;
        const cached = views.get(key);
        // Same turn as the context read: still the current selection.
        if (
          cached &&
          cached.generation === generation &&
          now() - cached.at <= SUGGESTED_BOTS_FRESH_FOR_MS
        )
          return cached.view;
        const answer = await refresh(context, key);
        // Every awaited answer, fresh or a failure's fallback, goes out only
        // for the account and organization selected when it returns, and only
        // when no save replaced it meanwhile; otherwise read again. The
        // generation is compared in the same turn the context check resumes.
        const current = keyOf(await deps.context()) === answer.key;
        if (current && answer.generation === generation) return answer.view;
      }
      throw new Error(
        'The selected account or organization, or its suggested Bots, changed while they were read.',
      );
    },
    async refreshOrganization(organizationId) {
      // A save or refresh makes every earlier read and cached list stale.
      generation += 1;
      const context = await deps.context();
      const key = keyOf(context);
      if (key === null || context.organizationId !== organizationId) return;
      await refresh(context, key);
    },
  };
}
