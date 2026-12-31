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
  if (revision === runtimeRevision)
    useAntigravityRuntimeStatus.setState({ status });
}

export function antigravitySignInState(
  snapshot: ModelRegistrySnapshot | null,
): NonNullable<ModelRegistrySnapshot['antigravitySignIn']> {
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

export function isAntigravityPlatform(
  platform: NodeJS.Platform = window.platform,
): boolean {
  return platform === 'darwin' || platform === 'linux' || platform === 'win32';
}

const HOST_SUPPORT_CHANNEL = 'antigravity-runtime:host-support';

const hostSupport = new WeakMap<object, Promise<boolean | undefined>>();
const SUPPORT_RETRY_MS: readonly number[] = [
  1_000, 2_000, 4_000, 8_000, 15_000,
];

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

export function useAntigravityHostSupported(enabled: boolean): boolean {
  return useAntigravityHostSupport(enabled) === true;
}
