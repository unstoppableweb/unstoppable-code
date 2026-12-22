import {
  CanopyOperationError,
  defineRuntimeModule,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  createWorkerAgentProviderHandlers,
  type WorkerAgentProviderInventory,
} from '@canopy/core-runtime/node/agent/providers';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  WORKER_AGENT_PROVIDER_FACTS_CODES,
  WORKER_AGENT_PROVIDER_FACTS_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_PROVIDER_FACTS_PUBLISH_GRANT,
  WORKER_AGENT_PROVIDER_IDS,
  WORKER_AGENT_PROVIDER_NAMES,
  WORKER_AGENT_PROVIDER_QUERY_DEFINITIONS,
  type WorkerAgentProvider,
  type WorkerAgentProviderFacts,
  type WorkerAgentProviderFactsPublishResult,
  type WorkerAgentProviderId,
} from '@canopy/protocol/canopy-core';
import { readDaemonProviderPlatformSupport } from './agent-providers';

/*
 * Daemon provider registry (CAN-9909): serves `worker.agent.provider.list`
 * on core-daemon's worker plane.
 *
 * Electron main keeps the host facts only it can read today (model registry,
 * provider sign-in probes, Ollama state, usage and organization model policy)
 * and publishes them per scope and probe mode as
 * `worker.agent.provider.facts.publish`. The registry owns the list: it
 * answers only for its own selection, keeps the providers its own platform
 * support (pinned runtime artifacts and platform checks) admits, supplies
 * the provider names and canonical order, and stamps the probe echo. Facts
 * live in memory only, so a restarted daemon answers `unavailable` until main
 * publishes again; nothing here reads a provider, a credential or a policy,
 * and nothing calls back into the publisher.
 */

/** Grants the launching desktop's proven peer needs to publish provider facts. */
export const WORKER_AGENT_PROVIDER_REGISTRY_PUBLISHER_GRANTS = [
  WORKER_AGENT_PROVIDER_FACTS_PUBLISH_GRANT,
] as const;

/**
 * Most desktop app runs whose facts one daemon keeps. Only the launching
 * desktop's proven peer publishes, so more than one is a handover; the least
 * recently used publisher is forgotten first.
 */
export const PROVIDER_FACTS_MAX_PUBLISHERS = 4;
/** Most scope and probe combinations held per publisher, least recent first out. */
export const PROVIDER_FACTS_MAX_SCOPES = 32;

/** The message a list read without published facts refuses with. */
export const PROVIDER_FACTS_ABSENT_MESSAGE =
  'No agent provider facts have been published for this scope.';

interface HeldProviderFacts {
  readonly revision: number;
  readonly facts: WorkerAgentProviderFacts;
  /** The facts as published, to accept an identical republish. */
  readonly fingerprint: string;
}

export interface DaemonAgentProviderRegistryOptions {
  readonly authorityId: string;
  readonly os: PlatformOperatingSystem;
  readonly arch?: string;
  readonly targetId?: string;
  /** Platform support in canonical order; defaults to the pinned artifacts. */
  readonly platformSupport?: () => readonly WorkerAgentProviderId[];
}

/** The key one scope and probe mode's facts are held under. */
export function providerFactsKey(
  scope: {
    readonly workspaceId?: string;
    readonly worktreeId?: string;
    readonly chatId?: string;
  },
  probe: boolean,
): string {
  return JSON.stringify([
    probe,
    scope.workspaceId ?? null,
    scope.worktreeId ?? null,
    scope.chatId ?? null,
  ]);
}

function invalidFacts(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

/** Refuses facts the list could not answer before they are held. */
function assertPublishableFacts(facts: WorkerAgentProviderFacts): void {
  const providers = new Set<WorkerAgentProviderId>();
  for (const provider of facts.providers) {
    if (providers.has(provider.providerId))
      throw invalidFacts('The provider facts repeat a provider.');
    providers.add(provider.providerId);
    const models = new Set<string>();
    for (const model of provider.models) {
      if (models.has(model.modelId))
        throw invalidFacts('The provider facts list a model twice.');
      models.add(model.modelId);
    }
  }
}

/** The list the registry answers from one scope's facts. */
export function composeProviderInventory(
  facts: WorkerAgentProviderFacts,
  platformSupport: readonly WorkerAgentProviderId[],
): WorkerAgentProviderInventory {
  const runnable = new Set(platformSupport);
  const providers: WorkerAgentProvider[] = [];
  for (const providerId of WORKER_AGENT_PROVIDER_IDS) {
    if (!runnable.has(providerId)) continue;
    const fact = facts.providers.find(
      (candidate) => candidate.providerId === providerId,
    );
    if (fact === undefined) continue;
    providers.push({
      providerId,
      name: WORKER_AGENT_PROVIDER_NAMES[providerId],
      authState: fact.authState,
      checkedAt: facts.checkedAt,
      models: fact.models.map((model) => ({ ...model })),
      usageLimit: fact.usageLimit,
    });
  }
  return { providers };
}

/**
 * Composes `worker.agent.provider.list` and
 * `worker.agent.provider.facts.publish` on the daemon's worker plane.
 */
export function createDaemonAgentProviderRegistryModule(
  options: DaemonAgentProviderRegistryOptions,
): RuntimeModule {
  const { authorityId, os } = options;
  const arch = options.arch ?? process.arch;
  const targetId = options.targetId ?? CANOPY_IN_PROCESS_WORKER_TARGET_ID;
  const platformSupport =
    options.platformSupport ??
    ((): readonly WorkerAgentProviderId[] =>
      readDaemonProviderPlatformSupport(os, arch));

  const held = new Map<string, Map<string, HeldProviderFacts>>();
  let activePublisherId: string | undefined;

  const publish = (params: {
    readonly publisherId: string;
    readonly revision: number;
    readonly facts: WorkerAgentProviderFacts;
  }): WorkerAgentProviderFactsPublishResult => {
    assertPublishableFacts(params.facts);
    const key = providerFactsKey(params.facts.scope, params.facts.probe);
    const fingerprint = JSON.stringify(params.facts);
    const scopes = held.get(params.publisherId);
    const current = scopes?.get(key);
    if (current) {
      if (
        params.revision < current.revision ||
        (params.revision === current.revision &&
          fingerprint !== current.fingerprint)
      )
        throw new CanopyOperationError({
          kind: 'conflict',
          code: WORKER_AGENT_PROVIDER_FACTS_CODES.revisionConflict,
          message:
            'Newer agent provider facts are already held for this scope.',
          retry: { kind: 'never' },
        });
      // Identical replay: accepted without letting a stale publisher take
      // a newer active publisher's place.
      if (params.revision === current.revision)
        return { publisherId: params.publisherId, revision: params.revision };
    }
    const next = scopes ?? new Map<string, HeldProviderFacts>();
    // Re-inserted, so this scope and this publisher become the most recent.
    next.delete(key);
    next.set(key, {
      revision: params.revision,
      facts: params.facts,
      fingerprint,
    });
    while (next.size > PROVIDER_FACTS_MAX_SCOPES) {
      const oldest = next.keys().next().value;
      if (oldest === undefined) break;
      next.delete(oldest);
    }
    held.delete(params.publisherId);
    held.set(params.publisherId, next);
    activePublisherId = params.publisherId;
    while (held.size > PROVIDER_FACTS_MAX_PUBLISHERS) {
      const oldest = held.keys().next().value;
      if (oldest === undefined) break;
      held.delete(oldest);
      if (activePublisherId === oldest) activePublisherId = undefined;
    }
    return { publisherId: params.publisherId, revision: params.revision };
  };

  const handlers = createWorkerAgentProviderHandlers({
    authorityId,
    targetId,
    list({ scope, probe }) {
      const facts =
        activePublisherId === undefined
          ? undefined
          : held.get(activePublisherId)?.get(providerFactsKey(scope, probe))
              ?.facts;
      if (facts === undefined)
        return Promise.reject(
          new CanopyOperationError({
            kind: 'unavailable',
            message: PROVIDER_FACTS_ABSENT_MESSAGE,
            retry: { kind: 'never' },
          }),
        );
      return Promise.resolve(
        composeProviderInventory(facts, platformSupport()),
      );
    },
    platformSupport: () => Promise.resolve(platformSupport()),
  });

  return defineRuntimeModule({
    name: 'worker.agent.providerRegistry',
    plane: 'worker',
    definitions: {
      queries: {
        'worker.agent.provider.list':
          WORKER_AGENT_PROVIDER_QUERY_DEFINITIONS['worker.agent.provider.list'],
      },
      instructions: WORKER_AGENT_PROVIDER_FACTS_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {
        'worker.agent.provider.list':
          handlers.queries['worker.agent.provider.list'],
      },
      instructions: {
        'worker.agent.provider.facts.publish': (params) =>
          Promise.resolve(publish(params)),
      },
      streams: {},
    },
  });
}
