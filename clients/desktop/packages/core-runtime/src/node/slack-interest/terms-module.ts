// ---------------------------------------------------------------------------
// `core.slack.interestTerms.*` (CAN-9910): core-daemon's Slack interest
// profile sync, Slack tab list/remove handlers, and non-blocking current
// terms snapshot for relevance triage.
//
// Shares the daemon's single `SlackInterestBlockListService` instance with
// `core.slack.interestBlockList.*`, so every block-list commit (whether from
// `core.slack.interestTerms.remove` or `core.slack.interestBlockList.add`)
// is serialized through one queue, increments the in-process generation,
// invalidates cached relevance snapshots synchronously, and triggers a
// bounded 1-minute reconciliation window until web core reflects the removal.
// ---------------------------------------------------------------------------

import {
  CORE_SLACK_INTEREST_TERMS_INSTRUCTION_DEFINITIONS,
  CORE_SLACK_INTEREST_TERMS_QUERY_DEFINITIONS,
  CoreSlackInterestLocalTermSchema,
  type CoreSlackInterestLocalTerm,
  type CoreSlackInterestTermsCurrentResult,
  type SlackInterestTerm,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import type {
  SlackInterestBlockListCallEnd,
  SlackInterestBlockListService,
} from './block-list';
import {
  buildSlackInterestTerms,
  slackInterestAgentLabel,
  type LocalSlackInterestTerm,
  type SlackInterestSources,
  type SlackInterestTermsBuild,
} from './interest-terms';
import {
  createSlackInterestSync,
  SLACK_INTEREST_REMOVAL_RETRY_MAX,
  SLACK_INTEREST_REMOVAL_RETRY_MS,
  type SlackInterestListening,
  type SlackInterestPushOutcome,
  type SlackInterestSync,
} from './profile-sync';
import {
  listSlackInterestTabTerms,
  removeSlackInterestTabTerm,
  type SlackInterestTabDeps,
} from './terms-tab';

export interface CoreSlackInterestTermsDeps {
  readonly blockList: SlackInterestBlockListService;
  readonly sources: SlackInterestSources;
  /** Slack's feature flag is on here, whatever the listening setting. */
  readonly offered: () => boolean;
  /** Slack listening: `on`, `off`, or `never`. */
  readonly listeningState: () => Promise<SlackInterestListening>;
  /** The signed-in account id, null when signed out, undefined when unknown. */
  readonly account: () => Promise<string | null | undefined>;
  /**
   * Pushes `terms` to web-core `core.slack.interestProfile.put` for `account`.
   * Must check `canShare()` immediately before dispatch for BOTH empty and
   * nonempty profiles and honor `signal` on teardown.
   */
  readonly push: (
    terms: readonly SlackInterestTerm[],
    account: string,
    canShare: () => boolean,
    signal: AbortSignal,
  ) => Promise<SlackInterestPushOutcome>;
  /**
   * Attaches source change listeners (preferences, feature flags, W5
   * workspace/worktree commits, Bot registry commits, Cloud account changes)
   * when the service starts; returns the unsubscribe callback.
   */
  readonly subscribeSources?: (hooks: {
    readonly request: () => void;
    readonly accountChanged: () => void;
    readonly consentChanged: (immediate?: boolean) => void;
  }) => () => void;
  /** Touches an admitting lease in the daemon registry before rename. */
  readonly touchLease?: (leaseId: string) => void;
  readonly now?: () => number;
  readonly setTimeout?: (
    callback: () => void,
    ms: number,
  ) => { cancel(): void };
  /** Logs carry counts and outcomes only, never a term. */
  readonly log: (message: string, meta: Record<string, unknown>) => void;
}

export interface CoreSlackInterestTermsModuleResult {
  readonly module: RuntimeModule;
  readonly getSync: () => SlackInterestSync | null;
}

function defaultSetTimeout(
  callback: () => void,
  ms: number,
): { cancel(): void } {
  const handle = setTimeout(callback, ms);
  handle.unref?.();
  return { cancel: (): void => clearTimeout(handle) };
}

function callEndFromContext(
  context: CanopyHandlerContext,
  touchLease?: (leaseId: string) => void,
): SlackInterestBlockListCallEnd {
  const { lease } = context;
  return {
    signal: context.signal,
    ...(context.metadata.deadlineAt !== undefined && {
      deadlineAt: context.metadata.deadlineAt,
    }),
    ...(lease !== undefined &&
      touchLease !== undefined && {
        checkLease: (): void => touchLease(lease.leaseId),
      }),
  };
}

function isCallLifecycleError(error: unknown): error is CanopyOperationError {
  return (
    error instanceof CanopyOperationError &&
    (error.payload.kind === 'cancelled' ||
      error.payload.kind === 'deadline_exceeded')
  );
}

export function createCoreSlackInterestTermsModule(
  deps: CoreSlackInterestTermsDeps,
): CoreSlackInterestTermsModuleResult {
  let sync: SlackInterestSync | null = null;
  let stopBlockListListener: (() => void) | null = null;
  let stopSourceListeners: (() => void) | null = null;
  let stopped = true;
  let accountGeneration = 0;
  let consentGeneration = 0;
  let builtBlockListGeneration: number | null = null;
  let builtAccountGeneration: number | null = null;
  let builtConsentGeneration: number | null = null;
  let lastKnownAccount: string | null = null;
  let pendingRemoval: {
    account: string | null;
    generation: number;
    attempts: number;
  } | null = null;

  const readBlockListKeys = async (): Promise<ReadonlySet<string> | null> => {
    const read = await deps.blockList.read();
    return read.state === 'read' ? new Set(read.keys) : null;
  };

  const buildFrom = async (
    blocked: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<SlackInterestTermsBuild> => {
    const built = await buildSlackInterestTerms(deps.sources, blocked, signal);
    for (const source of built.failedSources) {
      deps.log('Slack interest source unavailable', { source });
    }
    return built;
  };

  const isListeningOn = async (): Promise<boolean> =>
    !stopped && deps.offered() && (await deps.listeningState()) === 'on';

  const buildFreshTerms = async (): Promise<SlackInterestTermsBuild | null> => {
    if (stopped || !(await isListeningOn())) return null;
    const startConsentGen = consentGeneration;
    const read = await deps.blockList.readWithGeneration();
    if (
      stopped ||
      startConsentGen !== consentGeneration ||
      !(await isListeningOn())
    ) {
      return null;
    }
    if (read.state !== 'read') return null;
    if (
      stopped ||
      startConsentGen !== consentGeneration ||
      deps.blockList.generation() !== read.generation ||
      deps.blockList.addsInFlight() > 0
    ) {
      return null;
    }
    const built = await buildFrom(new Set(read.keys));
    if (
      stopped ||
      startConsentGen !== consentGeneration ||
      !(await isListeningOn()) ||
      deps.blockList.generation() !== read.generation ||
      deps.blockList.addsInFlight() > 0
    ) {
      return null;
    }
    return built;
  };

  const readTrackedAccount = async (): Promise<string | null | undefined> => {
    const current = await deps.account();
    if (typeof current === 'string') {
      lastKnownAccount = current;
    } else if (current === null) {
      lastKnownAccount = null;
    }
    return current;
  };

  const startSync = (): void => {
    if (sync !== null) return;
    stopped = false;
    const started = createSlackInterestSync({
      account: readTrackedAccount,
      listening: deps.listeningState,
      build: async (
        signal,
      ): Promise<SlackInterestTermsBuild | 'superseded' | null> => {
        builtBlockListGeneration = null;
        builtAccountGeneration = null;
        builtConsentGeneration = null;
        const startAccountGen = accountGeneration;
        const startConsentGen = consentGeneration;
        const stillAdmitted = (): boolean =>
          !stopped &&
          !signal?.aborted &&
          startAccountGen === accountGeneration &&
          startConsentGen === consentGeneration;
        // Verify authoritative consent BEFORE reading the block list so an
        // opted-out daemon never reads the block list or external sources.
        if (!stillAdmitted() || !(await isListeningOn()) || !stillAdmitted()) {
          return 'superseded';
        }
        const read = await deps.blockList.readWithGeneration();
        if (!stillAdmitted()) return 'superseded';
        if (read.state !== 'read') return null;
        const buildStillValid = (): boolean =>
          stillAdmitted() &&
          deps.blockList.generation() === read.generation &&
          deps.blockList.addsInFlight() === 0;
        if (!buildStillValid()) return 'superseded';
        // Re-verify authoritative consent AFTER reading the block list and
        // BEFORE querying external sources (Linear/workspaces/bots), then
        // re-check synchronous generations with zero awaits left before buildFrom.
        if (!(await isListeningOn()) || !buildStillValid()) {
          return 'superseded';
        }
        const built = await buildFrom(new Set(read.keys), signal);
        if (!buildStillValid()) return 'superseded';
        if (!(await isListeningOn()) || !buildStillValid()) {
          return 'superseded';
        }
        builtBlockListGeneration = read.generation;
        builtAccountGeneration = startAccountGen;
        builtConsentGeneration = startConsentGen;
        return built;
      },
      push: (terms, account, signal) => {
        const pushAccountGen = accountGeneration;
        const pushConsentGen = consentGeneration;
        const pushBuiltGen = builtBlockListGeneration;
        const empty = terms.length === 0;
        const canShare = (): boolean => {
          if (stopped || signal?.aborted) return false;
          if (accountGeneration !== pushAccountGen) return false;
          if (consentGeneration !== pushConsentGen) return false;
          if (empty) return true;
          return (
            deps.offered() &&
            deps.blockList.addsInFlight() === 0 &&
            pushBuiltGen !== null &&
            deps.blockList.generation() === pushBuiltGen &&
            builtBlockListGeneration === pushBuiltGen &&
            builtAccountGeneration === pushAccountGen &&
            builtConsentGeneration === pushConsentGen
          );
        };
        return deps.push(
          terms,
          account,
          canShare,
          signal ?? new AbortController().signal,
        );
      },
      reflected: (what, account): void => {
        if (pendingRemoval === null) return;
        const matchesAccount =
          pendingRemoval.account === null || pendingRemoval.account === account;
        const matchesBuild =
          what === 'deleted' ||
          (builtBlockListGeneration !== null &&
            builtBlockListGeneration >= pendingRemoval.generation);
        if (matchesAccount && matchesBuild) {
          pendingRemoval = null;
        }
      },
      retryDelayMs: (account): number | undefined => {
        if (pendingRemoval === null) return undefined;
        if (
          pendingRemoval.account !== null &&
          pendingRemoval.account !== account
        ) {
          return undefined;
        }
        if (pendingRemoval.attempts >= SLACK_INTEREST_REMOVAL_RETRY_MAX) {
          pendingRemoval = null;
          return undefined;
        }
        pendingRemoval.attempts += 1;
        return SLACK_INTEREST_REMOVAL_RETRY_MS;
      },
      now: deps.now ?? ((): number => Date.now()),
      setTimeout: deps.setTimeout ?? defaultSetTimeout,
      log: deps.log,
    });
    sync = started;
    stopBlockListListener = deps.blockList.onAdded(() => {
      // Synchronously invalidate cached relevance terms and arm the bounded
      // 1-minute reconciliation window for the affected account.
      builtBlockListGeneration = null;
      started.invalidateLatest?.();
      pendingRemoval = {
        account: lastKnownAccount,
        generation: deps.blockList.generation(),
        attempts: 0,
      };
      void started.syncNow();
    });
    stopSourceListeners =
      deps.subscribeSources?.({
        request: (): void => started.request(),
        accountChanged: (): void => {
          accountGeneration += 1;
          builtBlockListGeneration = null;
          builtAccountGeneration = null;
          started.accountChanged();
        },
        consentChanged: (immediate = false): void => {
          consentGeneration += 1;
          builtBlockListGeneration = null;
          builtConsentGeneration = null;
          started.consentChanged?.(immediate);
        },
      }) ?? null;
  };

  const stopSync = async (): Promise<void> => {
    stopped = true;
    stopSourceListeners?.();
    stopSourceListeners = null;
    stopBlockListListener?.();
    stopBlockListListener = null;
    const active = sync;
    sync = null;
    builtBlockListGeneration = null;
    builtAccountGeneration = null;
    builtConsentGeneration = null;
    pendingRemoval = null;
    if (active !== null) {
      await active.dispose();
    }
  };

  const termsForTab = async (): Promise<readonly LocalSlackInterestTerm[]> => {
    if (!(await isListeningOn())) return [];
    const built = sync === null ? null : await sync.builtTerms();
    if (!(await isListeningOn())) return [];
    if (built !== null) return built;
    return (await buildFreshTerms())?.terms ?? [];
  };

  const tabDeps = (context?: CanopyHandlerContext): SlackInterestTabDeps => ({
    listening: isListeningOn,
    offered: deps.offered,
    readBlockList: readBlockListKeys,
    terms: termsForTab,
    block: async (source, text): Promise<void> => {
      await deps.blockList.add(
        { agent: slackInterestAgentLabel(source), text },
        context ? callEndFromContext(context, deps.touchLease) : undefined,
      );
    },
  });

  const module: RuntimeModule = defineRuntimeModule({
    name: 'core.slack.interestTerms',
    plane: 'core',
    definitions: {
      queries: CORE_SLACK_INTEREST_TERMS_QUERY_DEFINITIONS,
      instructions: CORE_SLACK_INTEREST_TERMS_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'core.slack.interestTerms.list': (params) =>
          listSlackInterestTabTerms(tabDeps(), params.agent),
        'core.slack.interestTerms.current':
          async (): Promise<CoreSlackInterestTermsCurrentResult> => {
            const startConsentGen = consentGeneration;
            if (!(await isListeningOn())) {
              return { listening: false, terms: null };
            }
            if (
              consentGeneration !== startConsentGen &&
              !(await isListeningOn())
            ) {
              return { listening: false, terms: null };
            }
            if (stopped || !deps.offered()) {
              return { listening: false, terms: null };
            }
            if (sync === null || deps.blockList.addsInFlight() > 0) {
              return { listening: true, terms: null };
            }
            const snapshotFresh =
              builtBlockListGeneration !== null &&
              deps.blockList.generation() === builtBlockListGeneration &&
              builtAccountGeneration === accountGeneration &&
              builtConsentGeneration === consentGeneration;
            if (!snapshotFresh) {
              // Trigger a bounded rebuild without exposing stale/removed terms.
              void sync.currentTerms();
              return { listening: true, terms: null };
            }
            const current = sync.currentTerms();
            if (current === null) {
              return { listening: true, terms: null };
            }
            const validated: CoreSlackInterestLocalTerm[] = [];
            for (const term of current) {
              const parsed = CoreSlackInterestLocalTermSchema.safeParse(term);
              if (parsed.success) validated.push(parsed.data);
            }
            return { listening: true, terms: validated };
          },
      },
      instructions: {
        'core.slack.interestTerms.remove': async (
          params,
          context: CanopyHandlerContext,
        ) => {
          const lifecycle: { error: CanopyOperationError | null } = {
            error: null,
          };
          const base = tabDeps(context);
          const result = await removeSlackInterestTabTerm(
            {
              ...base,
              block: async (source, text): Promise<void> => {
                try {
                  await base.block(source, text);
                } catch (error) {
                  if (isCallLifecycleError(error)) {
                    lifecycle.error = error;
                  }
                  throw error;
                }
              },
            },
            params.agent,
            params.text,
          );
          if (lifecycle.error !== null) throw lifecycle.error;
          return result;
        },
      },
      streams: {},
    },
    services: [
      {
        name: 'core.slack.interestTerms.sync',
        plane: 'core',
        start: (): void => startSync(),
        stop: {
          3: (): Promise<void> => stopSync(),
        },
      },
    ],
  });

  return {
    module,
    getSync: () => sync,
  };
}
