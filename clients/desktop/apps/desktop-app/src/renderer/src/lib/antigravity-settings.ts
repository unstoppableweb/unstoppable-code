import type { HarnessSetupClient } from '@canopy/app-core';
import type { HarnessAntigravityRuntimeStatus } from '@canopy/protocol/remote-control/harness-setup';
import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { isChannelUnavailableRejection } from '@canopy/protocol/remote-control';
import { useEffect, useState } from 'react';
import { isRemoteWindow } from '@/client/relay-call';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';
import type { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import type { ModelRegistrySnapshot } from '@canopy/desktop-shared/types';

/** Runtime status shared by the Providers page and its rows across group changes. */
export const useAntigravityRuntimeStatus = create<{
  status: HarnessAntigravityRuntimeStatus | null | undefined;
}>(() => ({ status: undefined }));

let runtimeRevision = 0;

export function recordAntigravityInstall(
  status: HarnessAntigravityRuntimeStatus,
): void {
  runtimeRevision++;
  useAntigravityRuntimeStatus.setState({ status });
}

export async function readAntigravityRuntimeStatus(
  client: HarnessSetupClient['antigravity'] | undefined,
): Promise<void> {
  const revision = ++runtimeRevision;
  let status: HarnessAntigravityRuntimeStatus | null = null;
  try {
    status = (await client?.status()) ?? null;
  } catch (cause) {
    reportClientAppError(cause);
  }
  // An install or a later status request supersedes this read.
  if (revision === runtimeRevision)
    useAntigravityRuntimeStatus.setState({ status });
}

export function antigravitySignInState(
  snapshot: ModelRegistrySnapshot | null,
): NonNullable<ModelRegistrySnapshot['antigravitySignIn']> {
  // Older paired hosts supply only models. Only a positive result is conclusive.
  return (
    snapshot?.antigravitySignIn ??
    (snapshot?.antigravity?.length ? 'connected' : 'unknown')
  );
}

type FlagReader = Pick<
  ReturnType<typeof useFeatureFlagsStore.getState>,
  'isEnabled'
>;

export function isAntigravityHarnessReleased(state: FlagReader): boolean {
  return state.isEnabled(
    CLIENT_FEATURE_FLAGS.canopyDesktopAntigravityHarnessReleased.key,
  );
}

/**
 * Desktop operating systems with a pinned CLI on at least one architecture.
 * Main checks the host architecture against the release manifest.
 */
export function isAntigravityPlatform(
  platform: NodeJS.Platform = window.platform,
): boolean {
  return platform === 'darwin' || platform === 'linux' || platform === 'win32';
}

/** The host-support IPC channel, named in an older host's refusal. */
const HOST_SUPPORT_CHANNEL = 'antigravity-runtime:host-support';

/** Share in-flight reads and cache only definitive answers per window. */
const hostSupport = new WeakMap<object, Promise<boolean | undefined>>();
const SUPPORT_RETRY_MS: readonly number[] = [
  1_000, 2_000, 4_000, 8_000, 15_000,
];

/**
 * Whether main pins an Antigravity CLI for this host. It asks host support,
 * which reads the pinned artifacts without resolving or hashing the CLI. A controlled computer older than that
 * channel refuses it, so this falls back to its runtime status's `supported`.
 * A retryable local outage leaves support unknown until the next read.
 */
export function readAntigravityHostSupport(
  platform: NodeJS.Platform = window.platform,
): Promise<boolean | undefined> {
  if (!isAntigravityPlatform(platform)) return Promise.resolve(false);
  const runtime = window.api.antigravityRuntime;
  if (!runtime) return Promise.resolve(false);
  const known = hostSupport.get(runtime);
  if (known) return known;
  const read = runtime
    .hostSupported()
    .catch((reason: unknown) => {
      // Only a controlled computer older than this channel falls back.
      if (!isChannelUnavailableRejection(reason, HOST_SUPPORT_CHANNEL))
        throw reason;
      return runtime.status().then((status) => status.supported);
    })
    .catch((reason: unknown) => {
      hostSupport.delete(runtime);
      const failure = resolveIpcOperationFailure(reason);
      if (
        failure?.status === 'unavailable' &&
        failure.retry.kind === 'same_request' &&
        !isRemoteWindow()
      )
        return undefined;
      reportClientAppError(reason);
      return false;
    });
  hostSupport.set(runtime, read);
  return read;
}

/**
 * readAntigravityHostSupport for a component, asked only once `enabled` (the
 * caller's rollout and feature checks) is true, so a window with Google chats
 * off never asks main. Undefined until main answers, and while not enabled.
 */
export function useAntigravityHostSupport(
  enabled: boolean,
): boolean | undefined {
  const [supported, setSupported] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    if (!enabled) return undefined;
    let stopped = false;
    let reading = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unsubscribe: (() => void) | undefined;

    function stop(): void {
      stopped = true;
      clearTimeout(timer);
      unsubscribe?.();
      unsubscribe = undefined;
    }

    function load(): void {
      if (stopped || reading) return;
      clearTimeout(timer);
      reading = true;
      void readAntigravityHostSupport().then((value) => {
        reading = false;
        if (stopped) return;
        if (value !== undefined) {
          stop();
          setSupported(value);
          return;
        }
        // A lease can lapse without a health transition. Retry briefly, then
        // keep listening for recovery even after the timers are spent.
        unsubscribe ??= window.api.backgroundService.onStatusChanged(
          (status) => {
            if (status.state !== 'ok') return;
            attempt = 0;
            load();
          },
        );
        const delay = SUPPORT_RETRY_MS[attempt++];
        if (delay !== undefined) timer = setTimeout(load, delay);
      });
    }

    load();
    return stop;
  }, [enabled]);
  return enabled ? supported : undefined;
}

/** useAntigravityHostSupport, false until main answers. */
export function useAntigravityHostSupported(enabled: boolean): boolean {
  return useAntigravityHostSupport(enabled) === true;
}
