import { resolveCodexHomeFromEnvironment } from '@canopy/core-platform/codex-home';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { fingerprintProviderAuthStatus } from '@canopy/core-runtime/node/agent/provider-auth';
import type {
  CoreProviderAuthStatus,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type {
  DaemonChildHarness,
  DaemonChildSignIn,
} from './delegated-child-policy';

export const DAEMON_CHILD_SIGN_IN_WAIT_MS = 4_000;
export const DAEMON_CHILD_SIGN_IN_FRESH_MS = 30_000;

export interface DaemonChildSignInOptions {
  readonly recorded: (provider: DaemonChildHarness) => string | null;
  readonly record: (
    provider: DaemonChildHarness,
  ) => Promise<CoreProviderAuthStatus>;
  readonly probe: (
    provider: DaemonChildHarness,
  ) => Promise<CoreProviderAuthStatus>;
  readonly customProfile: (provider: DaemonChildHarness) => boolean;
  readonly pays: (
    scope: WorkerAgentTurnScope,
    provider: DaemonChildHarness,
  ) => Promise<boolean>;
  readonly waitMs?: number;
  readonly now?: () => number;
}

type Environment = Readonly<Record<string, string | undefined>>;

export function checksOtherCodexHome(
  checked: Environment,
  child: Environment,
  os: PlatformOperatingSystem,
): boolean {
  const home = resolveCodexHomeFromEnvironment({ environment: checked, os });
  return (
    home === null ||
    home !== resolveCodexHomeFromEnvironment({ environment: child, os })
  );
}

export function createDaemonChildSignIn(
  options: DaemonChildSignInOptions,
): (
  scope: WorkerAgentTurnScope,
  provider: DaemonChildHarness,
) => Promise<DaemonChildSignIn> {
  const waitMs = options.waitMs ?? DAEMON_CHILD_SIGN_IN_WAIT_MS;
  const now = options.now ?? ((): number => performance.now());
  const probes = new Map<
    DaemonChildHarness,
    { answer: Promise<CoreProviderAuthStatus>; at: number | undefined }
  >();
  const ask = (
    provider: DaemonChildHarness,
  ): Promise<CoreProviderAuthStatus> => {
    const last = probes.get(provider);
    if (
      last &&
      (last.at === undefined ||
        now() - last.at <= DAEMON_CHILD_SIGN_IN_FRESH_MS)
    )
      return last.answer;
    const probe = {
      answer: options.probe(provider),
      at: undefined as number | undefined,
    };
    probes.set(provider, probe);
    void probe.answer.then(
      (status) => {
        probe.at = now();
        if (status.probeFailed === true && probes.get(provider) === probe)
          probes.delete(provider);
      },
      () => {
        if (probes.get(provider) === probe) probes.delete(provider);
      },
    );
    return probe.answer;
  };
  return async (scope, provider) => {
    if (options.customProfile(provider)) return 'other_account';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const status = await Promise.race([
      (options.recorded(provider) === null
        ? options.record(provider)
        : ask(provider)
      ).catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), waitMs);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    if (!status || status.probeFailed === true) return 'unconfirmed';
    if (!status.authenticated) return 'signed_out';
    const account =
      status.authFingerprint ?? fingerprintProviderAuthStatus(status);
    return account === options.recorded(provider) &&
      (await options.pays(scope, provider))
      ? 'ready'
      : 'other_account';
  };
}
