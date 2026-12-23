import { randomUUID } from 'node:crypto';
import {
  isWorkerHelperProxyLease,
  WORKER_AGENT_TURN_CREDENTIALS_MAX,
  WorkerAgentTurnCredentialAttestationSchema,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostResult,
  type WorkerAgentTurnCredentialAttestation,
  type WorkerAgentTurnCredentialBinding,
  type WorkerAgentTurnCredentialRoute,
} from '@canopy/protocol/canopy-core';

/*
 * Electron main's side of chat turn credential attestations (CAN-6995
 * native_auth, option A: "main vouches per launch attempt"). Main stays the
 * credential custodian (QR-4). For one daemon launch attempt it reads its
 * own view of the chat's route and, only when that is the route the daemon
 * bound, answers a single-use attestation of the binding:
 * - `native`: main's own native sign-in for the provider (no user-supplied
 *   key); no lease, the provider CLI reads its own profile;
 * - an account proxy, model gateway or AI Credits route: a turn-scoped
 *   loopback lease in the helper broker shape (a loopback URL and a fixed
 *   sentinel; the upstream credential stays here), modelled on the helper
 *   proxy ticket. It is held until the daemon releases it or its
 *   subscription ends;
 * - an E2E build's test-only profile (the mock transport the UI automation
 *   sets): attested as `test`, with the mock transport as its lease.
 * A user-supplied API key has no loopback broker, so it is refused: the
 * key never leaves main. A non-native Codex route is refused too, until the
 * daemon's Codex harness applies a leased provider block. Anything else that can't be proven is refused.
 */

type Provider = WorkerAgentTurnCredentialBinding['provider'];
type AttestRequest = Extract<
  WorkerAgentHostActionRequest,
  { kind: 'owner.turnCredential.attest' }
>;

/** A loopback route main holds for one turn. */
export interface TurnCredentialRouteLease {
  readonly envOverride?: Readonly<Record<string, string>>;
  readonly codexConfig?: Readonly<Record<string, unknown>>;
  readonly sdkModel?: string;
  readonly aiCreditsRouted: boolean;
  readonly modelGatewayRouted?: boolean;
  readonly accountProxyRouted?: boolean;
  release(): void;
}

export interface DaemonTurnCredentialIssuerDeps {
  /** The E2E build's test-only profile transport, if one is set. */
  readonly testProfile: (
    provider: Provider,
  ) => Promise<{ readonly env?: Readonly<Record<string, string>> } | undefined>;
  readonly nativeAuthenticated: (provider: Provider) => Promise<boolean>;
  readonly userSuppliedCredential: (
    provider: Provider,
    workspaceId: string,
  ) => Promise<boolean>;
  /** Main's routing for the turn's model: null is the native route. */
  readonly routing: (
    binding: WorkerAgentTurnCredentialBinding,
    model: string | undefined,
    signal: AbortSignal,
  ) => Promise<{
    readonly accountProxyRouted: boolean;
    readonly modelGatewayRouted: boolean;
  } | null>;
  /** Resolves and holds the loopback route of a non-native turn. */
  readonly leaseRoute: (
    binding: WorkerAgentTurnCredentialBinding,
    model: string | undefined,
    signal: AbortSignal,
  ) => Promise<TurnCredentialRouteLease>;
}

interface Held {
  readonly binding: WorkerAgentTurnCredentialBinding;
  readonly release: () => void;
}

export interface DaemonTurnCredentialIssuer {
  answer(
    request: WorkerAgentHostActionRequest & {
      kind: 'owner.turnCredential.attest' | 'owner.turnCredential.release';
    },
    signal: AbortSignal,
  ): Promise<{
    result: WorkerAgentHostResult;
    /** Drops what this answer holds, when the daemon never applied it. */
    forget?: () => void;
  }>;
  /** Drops every attestation and lease: the daemon's subscription ended. */
  releaseAll(): void;
  size(): number;
}

function mainRoute(
  routed: Awaited<ReturnType<DaemonTurnCredentialIssuerDeps['routing']>>,
  userSupplied: boolean,
): WorkerAgentTurnCredentialRoute {
  if (routed?.accountProxyRouted) return 'accountProxy';
  if (routed?.modelGatewayRouted) return 'modelGateway';
  if (routed) return 'aiCredits';
  return userSupplied ? 'apiKey' : 'native';
}

export function createDaemonTurnCredentialIssuer(
  deps: DaemonTurnCredentialIssuerDeps,
): DaemonTurnCredentialIssuer {
  const held = new Map<string, Held>();

  const releaseOne = (attestationId: string): void => {
    const entry = held.get(attestationId);
    held.delete(attestationId);
    entry?.release();
  };

  const attest = async (
    request: AttestRequest,
    signal: AbortSignal,
  ): Promise<
    WorkerAgentTurnCredentialAttestation & { release: () => void }
  > => {
    const { binding, model } = request;
    const attestationId = randomUUID();
    const test = await deps.testProfile(binding.provider);
    if (test) {
      // A test profile stands in for the native route only.
      if (binding.route !== 'native')
        throw new Error('The test profile vouches for the native route only.');
      return {
        attestationId,
        binding,
        profile: 'test',
        ...(test.env && {
          lease: { leaseId: randomUUID(), envOverride: { ...test.env } },
        }),
        release: () => undefined,
      };
    }
    // The daemon's Codex harness applies no leased provider block yet, so a
    // Codex turn is vouched for on its native route only; nothing is leased.
    if (binding.provider === 'codex' && binding.route !== 'native')
      throw new Error(
        'A Codex turn runs on its native route only on the background service.',
      );
    const userSupplied = await deps.userSuppliedCredential(
      binding.provider,
      binding.scope.workspaceId,
    );
    const routed = await deps.routing(binding, model, signal);
    const route = mainRoute(routed, userSupplied);
    if (route !== binding.route)
      throw new Error(
        'The desktop sees a different billing route for this turn.',
      );
    if (route === 'apiKey')
      throw new Error('A user-supplied provider key stays in the desktop app.');
    if (route === 'native') {
      if (!(await deps.nativeAuthenticated(binding.provider)))
        throw new Error('The provider is not signed in on this desktop.');
      return {
        attestationId,
        binding,
        profile: 'default',
        release: () => undefined,
      };
    }
    const lease = await deps.leaseRoute(binding, model, signal);
    const leaseId = randomUUID();
    const crossing = {
      leaseId,
      ...(lease.envOverride && { envOverride: { ...lease.envOverride } }),
      ...(lease.codexConfig && {
        codexConfig: JSON.parse(JSON.stringify(lease.codexConfig)) as Record<
          string,
          never
        >,
      }),
    };
    // Only the broker's loopback shape crosses, for the route it was bound to.
    const fits =
      (route === 'accountProxy') === (lease.accountProxyRouted === true) &&
      (route === 'modelGateway') === (lease.modelGatewayRouted === true) &&
      (route === 'aiCredits') === lease.aiCreditsRouted &&
      isWorkerHelperProxyLease({
        ...crossing,
        harness: binding.provider,
        providerType: binding.provider,
        source: 'turn',
        aiCreditsRouted: lease.aiCreditsRouted,
        ...(lease.modelGatewayRouted && { modelGatewayRouted: true }),
        ...(lease.accountProxyRouted && { accountProxyRouted: true }),
        ...(lease.sdkModel !== undefined && { sdkModel: lease.sdkModel }),
      });
    if (!fits) {
      lease.release();
      throw new Error('This route cannot be leased to the background service.');
    }
    return {
      attestationId,
      binding,
      profile: 'default',
      lease: crossing,
      release: () => lease.release(),
    };
  };

  return {
    async answer(request, signal) {
      if (request.kind === 'owner.turnCredential.release') {
        releaseOne(request.attestationId);
        return { result: { status: 'turnCredential.released' } };
      }
      // A new check of the same attempt replaces the one before it.
      for (const [id, entry] of held)
        if (
          entry.binding.attemptRef === request.binding.attemptRef &&
          entry.binding.admissionGeneration ===
            request.binding.admissionGeneration
        )
          releaseOne(id);
      if (held.size >= WORKER_AGENT_TURN_CREDENTIALS_MAX)
        throw new Error('Too many background chat turns hold a credential.');
      const { release, ...attestation } = await attest(request, signal);
      const parsed =
        WorkerAgentTurnCredentialAttestationSchema.safeParse(attestation);
      if (!parsed.success || signal.aborted) {
        release();
        throw new Error('The desktop could not vouch for this turn.');
      }
      held.set(attestation.attestationId, {
        binding: attestation.binding,
        release,
      });
      return {
        result: { status: 'turnCredential.attested', attestation },
        forget: () => releaseOne(attestation.attestationId),
      };
    },
    releaseAll() {
      const entries = [...held.values()];
      held.clear();
      for (const entry of entries) entry.release();
    },
    size: () => held.size,
  };
}
