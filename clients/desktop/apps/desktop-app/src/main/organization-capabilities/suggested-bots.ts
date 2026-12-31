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

export const SUGGESTED_BOTS_FRESH_FOR_MS = 60_000;

export interface SuggestedBotsContext {
  readonly accountId: string | null;
  readonly organizationId: string | null;
  readonly organizationName: string | null;
}

export interface OrganizationSuggestedBotsService {
  list(): Promise<OrganizationSuggestedBotsView>;
  refreshOrganization(organizationId: string): Promise<void>;
}

const keyOf = (context: SuggestedBotsContext): string | null =>
  context.accountId === null || context.organizationId === null
    ? null
    : `${context.accountId}\0${context.organizationId}`;

const sameView = (
  a: OrganizationSuggestedBotsView,
  b: OrganizationSuggestedBotsView,
): boolean => JSON.stringify(a) === JSON.stringify(b);

interface KeyedView {
  readonly key: string;
  readonly generation: number;
  readonly view: OrganizationSuggestedBotsView;
}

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

const LIST_ATTEMPTS = 2;

export function createOrganizationSuggestedBotsService(deps: {
  read(
    organizationId: string,
  ): Promise<OrganizationCapabilityRead<CatalogOrganizationDefaultsGetResult>>;
  context(): Promise<SuggestedBotsContext>;
  onChanged(view: OrganizationSuggestedBotsView): void;
  now?: () => number;
}): OrganizationSuggestedBotsService {
  const now = deps.now ?? Date.now;
  let generation = 0;
  const views = new Map<
    string,
    {
      readonly at: number;
      readonly generation: number;
      readonly view: OrganizationSuggestedBotsView;
    }
  >();
  const inFlight = new Map<
    string,
    { readonly generation: number; readonly read: Promise<KeyedView> }
  >();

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
      const kept = views.get(key);
      if (kept) return { key, generation: kept.generation, view: kept.view };
      throw outcome.error;
    }
    const view: OrganizationSuggestedBotsView = {
      accountId: context.accountId,
      organizationId: context.organizationId,
      organizationName: context.organizationName,
      revision: outcome.kind === 'ok' ? outcome.value.revision : 0,
      bots:
        outcome.kind === 'ok'
          ? parseOrganizationSuggestedBots(outcome.value.suggestedBots?.items)
          : [],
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
        if (
          cached &&
          cached.generation === generation &&
          now() - cached.at <= SUGGESTED_BOTS_FRESH_FOR_MS
        )
          return cached.view;
        const answer = await refresh(context, key);
        const current = keyOf(await deps.context()) === answer.key;
        if (current && answer.generation === generation) return answer.view;
      }
      throw new Error(
        'The selected account or organization, or its suggested Bots, changed while they were read.',
      );
    },
    async refreshOrganization(organizationId) {
      generation += 1;
      const context = await deps.context();
      const key = keyOf(context);
      if (key === null || context.organizationId !== organizationId) return;
      await refresh(context, key);
    },
  };
}
