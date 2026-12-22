import { isDeepStrictEqual } from 'node:util';
import {
  isWorkerHelperProxyLease,
  WorkerAgentTurnCredentialAttestationSchema,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
  type WorkerAgentTurnCredentialAttestation,
  type WorkerAgentTurnCredentialBinding,
} from '@canopy/protocol/canopy-core';
import type { DaemonAgentWorker } from './agent-host-worker';

/*
 * Chat turn credentials (CAN-6995 native_auth, option A: "main vouches per
 * launch attempt"). Electron main stays the credential custodian (QR-4): the
 * daemon never holds a provider credential. For each launch attempt the
 * daemon asks its owner, over `worker.agent.hostRequests`, to vouch for the
 * credential the attempt would use, bound to the attempt, its admission
 * generation, chat scope, provider and route. A route only main can reach
 * comes with a turn-scoped loopback lease in the helper broker's shape.
 *
 * The daemon accepts an attestation once, and only on an exact match of its
 * binding; it binds it to the one run the attempt starts and releases it when
 * that run ends (completion, cancel, abort, error or loss). Fail closed: no
 * owner, a refusal, a wrong answer, a replay or a mismatch proves nothing,
 * and an owner that goes away mid-turn stops every turn it vouched for.
 */

// Substituted at build time; only an E2E build admits a test-only profile.
declare const __CANOPY_E2E__: boolean | undefined;

/** Whether this build may run a turn on a test-only profile (E2E only). */
function e2eBuild(): boolean {
  return typeof __CANOPY_E2E__ !== 'undefined' && __CANOPY_E2E__ === true;
}

/** How long an attestation waits for its run before it is released. */
export const TURN_CREDENTIAL_BIND_MS = 60_000;
/** How long an attestation request waits for the owner. */
export const TURN_CREDENTIAL_ATTEST_MS = 15_000;
/** Attestation ids remembered to refuse a replay. */
const CONSUMED_MEMORY = 4_096;

/** The owner channel these requests travel on: the daemon's one broker. */
export interface DaemonTurnCredentialOwner {
  raise(
    request: WorkerAgentHostActionRequest,
    signal: AbortSignal,
    options?: { deadlineMs?: number },
  ): Promise<WorkerAgentHostResult>;
  onOwnerLost(listener: () => void): () => void;
}

export type DaemonTurnCredentialRefusal =
  /** No owner answered: main is down, or never subscribed. */
  | 'owner_unavailable'
  /** The owner refused to vouch (its view differs, or it can't lease). */
  | 'owner_refused'
  /** The answer was not an attestation of this exact binding. */
  | 'binding_mismatch'
  /** The attestation id was already accepted once. */
  | 'replayed'
  /** The route needs a loopback lease the answer did not validly carry. */
  | 'lease_invalid'
  /**
   * The daemon can't run this route: a Codex turn runs only on its native
   * route until the Codex harness applies a leased provider block.
   */
  | 'route_unsupported'
  /** The attempt's run already holds an attestation; none is asked again. */
  | 'run_bound';

export type DaemonTurnCredentialOutcome =
  | { readonly ok: true; readonly attestationId: string }
  | { readonly ok: false; readonly reason: DaemonTurnCredentialRefusal };

/** What a run bound to an accepted attestation may read. */
export interface DaemonTurnCredentialGrant {
  readonly binding: WorkerAgentTurnCredentialBinding;
  readonly profile: WorkerAgentTurnCredentialAttestation['profile'];
  /** The lease's env, applied to the provider's spawn only. */
  readonly env?: Readonly<Record<string, string>>;
}

export interface DaemonTurnCredentials {
  attest(
    binding: WorkerAgentTurnCredentialBinding,
    options?: { readonly model?: string; readonly signal?: AbortSignal },
  ): Promise<DaemonTurnCredentialOutcome>;
  /** The grant of a run bound to its attestation, or undefined. */
  forRun(turnRunId: string): DaemonTurnCredentialGrant | undefined;
  /** The worker whose bound turns hold their attestation for their life. */
  wrap(worker: DaemonAgentWorker): DaemonAgentWorker;
  /** Live attestations, for tests and health. */
  size(): number;
  close(): void;
}

interface Entry {
  readonly attestation: WorkerAgentTurnCredentialAttestation;
  readonly epoch: number;
  timer?: ReturnType<typeof setTimeout>;
  turnRunId?: string;
  /** Stops the bound run; set once its binding exists. */
  stop?: () => void;
  /** The owner went away before the run's binding existed. */
  lost?: boolean;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const TEST_ENV_KEYS = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
]);

/** A test profile's lease: the E2E mock transport on loopback, nothing else. */
function isTestLease(
  lease: NonNullable<WorkerAgentTurnCredentialAttestation['lease']>,
): boolean {
  if (lease.codexConfig !== undefined || !lease.envOverride) return false;
  const env = lease.envOverride;
  if (Object.keys(env).some((key) => !TEST_ENV_KEYS.has(key))) return false;
  const base = env.ANTHROPIC_BASE_URL;
  if (base === undefined) return false;
  try {
    const url = new URL(base);
    return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/** A default profile's lease: exactly the helper broker's loopback shape. */
function isRouteLease(
  attestation: WorkerAgentTurnCredentialAttestation,
): boolean {
  const { lease, binding } = attestation;
  if (!lease) return false;
  const { route, provider } = binding;
  if (route === 'native' || route === 'apiKey') return false;
  const model = lease.codexConfig?.model;
  return isWorkerHelperProxyLease({
    leaseId: lease.leaseId,
    harness: provider,
    providerType: provider,
    source: 'turn',
    aiCreditsRouted: route === 'aiCredits',
    ...(route === 'modelGateway' && { modelGatewayRouted: true }),
    ...(route === 'accountProxy' && { accountProxyRouted: true }),
    ...(typeof model === 'string' && { sdkModel: model }),
    ...(lease.envOverride && { envOverride: lease.envOverride }),
    ...(lease.codexConfig && { codexConfig: lease.codexConfig }),
  });
}

/** Whether the attestation carries the lease its route and profile need. */
function leaseFits(
  attestation: WorkerAgentTurnCredentialAttestation,
  testProfiles: boolean,
): boolean {
  const { lease, profile, binding } = attestation;
  // A test profile vouches for the native route, and only in an E2E build.
  if (profile === 'test')
    return (
      testProfiles &&
      binding.route === 'native' &&
      (!lease || isTestLease(lease))
    );
  if (binding.route === 'native') return lease === undefined;
  // No Codex harness applies a leased provider block yet: refused.
  if (!daemonAppliesLease(binding)) return false;
  return isRouteLease(attestation);
}

/**
 * Whether the daemon can run a turn on this binding's route. A non-native
 * route's lease reaches only the Claude CLI's spawn env; the Codex harness
 * applies no leased provider block, so a Codex turn runs natively only.
 */
function daemonAppliesLease(
  binding: Pick<WorkerAgentTurnCredentialBinding, 'provider' | 'route'>,
): boolean {
  return binding.route === 'native' || binding.provider === 'claude';
}

export function createDaemonTurnCredentials(options: {
  readonly owner: DaemonTurnCredentialOwner;
  readonly bindMs?: number;
  readonly attestMs?: number;
  /** Tests only: admit a test-only profile outside an E2E build. */
  readonly testProfiles?: boolean;
}): DaemonTurnCredentials {
  const testProfiles = options.testProfiles ?? e2eBuild();
  const bindMs = options.bindMs ?? TURN_CREDENTIAL_BIND_MS;
  const attestMs = options.attestMs ?? TURN_CREDENTIAL_ATTEST_MS;
  /** attemptRef -> its live attestation. */
  const live = new Map<string, Entry>();
  /** turnRunId -> the attestation its run holds. */
  const runs = new Map<string, Entry>();
  const consumed = new Set<string>();
  let epoch = 0;
  let closed = false;

  const consume = (attestationId: string): boolean => {
    if (consumed.has(attestationId)) return false;
    consumed.add(attestationId);
    for (const id of consumed) {
      if (consumed.size <= CONSUMED_MEMORY) break;
      consumed.delete(id);
    }
    return true;
  };

  /** Asks the owner to drop an attestation; it drops all of them on loss. */
  const releaseOnOwner = (attestationId: string): void => {
    void options.owner
      .raise(
        { kind: 'owner.turnCredential.release', attestationId },
        AbortSignal.timeout(attestMs),
        { deadlineMs: attestMs },
      )
      .catch(() => undefined);
  };

  const drop = (entry: Entry, notifyOwner: boolean): void => {
    clearTimeout(entry.timer);
    const { attemptRef } = entry.attestation.binding;
    if (live.get(attemptRef) === entry) live.delete(attemptRef);
    if (entry.turnRunId !== undefined && runs.get(entry.turnRunId) === entry)
      runs.delete(entry.turnRunId);
    if (notifyOwner && entry.epoch === epoch)
      releaseOnOwner(entry.attestation.attestationId);
  };

  // Fail closed mid-turn: the owner that vouched is gone, and with it every
  // lease it held. Each bound run stops; nothing relaunches it.
  const stopWatching = options.owner.onOwnerLost(() => {
    epoch += 1;
    const entries = [...new Set([...live.values(), ...runs.values()])];
    live.clear();
    runs.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.lost = true;
      entry.stop?.();
    }
  });

  const refused = (
    reason: DaemonTurnCredentialRefusal,
  ): DaemonTurnCredentialOutcome => ({ ok: false, reason });

  return {
    async attest(binding, attestOptions = {}) {
      if (closed) return refused('owner_unavailable');
      // Nothing is asked of the owner for a route the daemon can't run.
      if (!daemonAppliesLease(binding)) return refused('route_unsupported');
      // A run bound to this attempt holds its attestation and lease; asking
      // again would have the owner replace (drop) the lease of that run.
      const bound = (): boolean =>
        live.get(binding.attemptRef)?.turnRunId !== undefined;
      if (bound()) return refused('run_bound');
      const raisedEpoch = epoch;
      let result: WorkerAgentHostResult;
      try {
        const signal = attestOptions.signal
          ? AbortSignal.any([
              attestOptions.signal,
              AbortSignal.timeout(attestMs),
            ])
          : AbortSignal.timeout(attestMs);
        result = await options.owner.raise(
          {
            kind: 'owner.turnCredential.attest',
            binding,
            ...(attestOptions.model !== undefined && {
              model: attestOptions.model,
            }),
          },
          signal,
          { deadlineMs: attestMs },
        );
      } catch {
        return refused('owner_unavailable');
      }
      if (result.status === 'failure') return refused('owner_refused');
      if (result.status !== 'turnCredential.attested')
        return refused('binding_mismatch');
      const parsed = WorkerAgentTurnCredentialAttestationSchema.safeParse(
        result.attestation,
      );
      if (!parsed.success) return refused('binding_mismatch');
      const attestation = parsed.data;
      if (!consume(attestation.attestationId)) return refused('replayed');
      // Answered across an owner change: a replacing owner may have granted
      // the replayed request, so the grant is released, never left to count
      // against the owner's cap. (A lost owner's grant is gone already.)
      if (closed || raisedEpoch !== epoch) {
        if (!closed) releaseOnOwner(attestation.attestationId);
        return refused('owner_unavailable');
      }
      if (!isDeepStrictEqual(attestation.binding, binding)) {
        releaseOnOwner(attestation.attestationId);
        return refused('binding_mismatch');
      }
      if (!leaseFits(attestation, testProfiles)) {
        releaseOnOwner(attestation.attestationId);
        return refused('lease_invalid');
      }
      // A newer check of the same attempt replaces the older attestation.
      const previous = live.get(binding.attemptRef);
      if (previous && previous.turnRunId === undefined) drop(previous, true);
      else if (previous) {
        // A run bound while this was asked: it keeps its own attestation.
        releaseOnOwner(attestation.attestationId);
        return refused('run_bound');
      }
      const entry: Entry = { attestation, epoch };
      entry.timer = setTimeout(() => drop(entry, true), bindMs);
      entry.timer.unref?.();
      live.set(binding.attemptRef, entry);
      return { ok: true, attestationId: attestation.attestationId };
    },

    forRun(turnRunId) {
      const entry = runs.get(turnRunId);
      if (!entry || entry.lost || entry.epoch !== epoch) return undefined;
      const { binding, profile, lease } = entry.attestation;
      return {
        binding,
        profile,
        ...(lease?.envOverride && { env: { ...lease.envOverride } }),
      };
    },

    wrap(worker) {
      return {
        ...worker,
        bindTurn: async (params, attempt, signal, sink) => {
          const entry = live.get(attempt.attemptRef);
          const { binding } = entry?.attestation ?? {};
          // Each attestation starts one run, of the attempt and generation
          // it was given for, in its chat; anything else is refused before
          // the host is reached.
          if (
            !entry ||
            !binding ||
            entry.lost ||
            entry.epoch !== epoch ||
            entry.turnRunId !== undefined ||
            runs.has(params.turnRunId) ||
            binding.admissionGeneration !== attempt.generation ||
            binding.scope.workspaceId !== params.scope.workspaceId ||
            binding.scope.worktreeId !== params.scope.worktreeId ||
            binding.scope.chatId !== params.scope.chatId
          )
            throw new Error(
              'This turn has no credential its owner vouched for.',
            );
          clearTimeout(entry.timer);
          entry.turnRunId = params.turnRunId;
          runs.set(params.turnRunId, entry);
          let bound: Awaited<ReturnType<DaemonAgentWorker['bindTurn']>>;
          try {
            bound = await worker.bindTurn(params, attempt, signal, sink);
          } catch (error) {
            drop(entry, true);
            throw error;
          }
          entry.stop = (): void => {
            bound.revoke();
          };
          // The lease lives exactly as long as the run: its result settles
          // on completion, cancel, abort, error and loss alike.
          void bound.result
            .catch(() => undefined)
            .finally(() => drop(entry, true));
          // The owner left while the host prepared the run.
          if (entry.lost) entry.stop();
          return bound;
        },
      };
    },

    size: () => new Set([...live.values(), ...runs.values()]).size,

    close() {
      closed = true;
      stopWatching();
      for (const entry of [...live.values(), ...runs.values()]) {
        clearTimeout(entry.timer);
        entry.lost = true;
        entry.stop?.();
      }
      live.clear();
      runs.clear();
    },
  };
}
