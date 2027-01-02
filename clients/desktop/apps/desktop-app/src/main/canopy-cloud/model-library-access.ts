import {
  AI_CREDITS_WORK_OWNER_HEADER,
  type ModelLibraryAccess,
  type WorkOwner,
} from '@canopy/protocol';
import type { CanopyCloudModelLibraryAccessState } from '@canopy/desktop-shared/types';
import { cloudAccountIdentityKey } from '@canopy/desktop-shared/lib/guest-account';
import {
  loadCanopyCloudAccount,
  getCanopyCloudCredentials,
  subscribeCanopyCloudAccountChanges,
  type CanopyCloudAccountEntry,
} from '../lib/canopy-cloud-account-store';
import {
  probeEntitlementsSummary,
  type EntitlementsSummaryProbe,
} from './entitlements';
import { parseSseEvents } from '../plans/plan-realtime-subscription';
import { CanopyCloudConfigError } from './config';

interface AccessSubscription {
  readonly callbacks: Set<(credentialsChanged?: boolean) => void>;
  readonly stop: () => void;
}
const accessSubscriptions = new Map<string, AccessSubscription>();

export async function subscribeModelLibraryAccess(
  owner: WorkOwner,
  onChanged: (credentialsChanged?: boolean) => void,
): Promise<() => void> {
  let credentials: Awaited<ReturnType<typeof getCanopyCloudCredentials>>;
  try {
    credentials = await getCanopyCloudCredentials();
  } catch (error) {
    if (
      !(error instanceof CanopyCloudConfigError) ||
      error.code !== 'api-key-required'
    )
      throw error;
    const unsubscribe = subscribeCanopyCloudAccountChanges((): void => {
      unsubscribe();
      onChanged(true);
    });
    return unsubscribe;
  }
  const key = `${credentials.baseUrl}|${credentials.apiKey}|${modelLibraryWorkOwnerKey(owner)}`;
  let subscription = accessSubscriptions.get(key);
  if (!subscription) {
    const controller = new AbortController();
    const callbacks = new Set<(credentialsChanged?: boolean) => void>();
    let cursor: string | undefined;
    let connected = false;
    let attempt = 0;
    const notify = (credentialsChanged = false): void =>
      callbacks.forEach((callback): void => callback(credentialsChanged));
    const unsubscribeAccount = subscribeCanopyCloudAccountChanges((): void => {
      controller.abort();
      accessSubscriptions.delete(key);
      notify(true);
    });
    const stop = (): void => {
      controller.abort();
      unsubscribeAccount();
      if (accessSubscriptions.get(key)?.callbacks === callbacks)
        accessSubscriptions.delete(key);
    };
    subscription = { callbacks, stop };
    accessSubscriptions.set(key, subscription);
    const run = async (): Promise<void> => {
      while (!controller.signal.aborted) {
        try {
          const response = await fetch(
            `${credentials.baseUrl}/api/v1/ai-credits/model-library/stream`,
            {
              headers: {
                Accept: 'text/event-stream',
                Authorization: `Bearer ${credentials.apiKey}`,
                [AI_CREDITS_WORK_OWNER_HEADER]:
                  owner.kind === 'personal'
                    ? 'personal'
                    : `org:${owner.organizationId}`,
                ...(cursor === undefined ? {} : { 'Last-Event-ID': cursor }),
              },
              signal: controller.signal,
            },
          );
          if ([401, 403, 404].includes(response.status)) return;
          if (!response.ok || !response.body)
            throw new Error('Access stream unavailable');
          if (connected) notify();
          connected = true;
          attempt = 0;
          const reader = response.body.getReader();
          const cancelReader = (): void => {
            void reader.cancel().catch(() => undefined);
          };
          controller.signal.addEventListener('abort', cancelReader, {
            once: true,
          });
          const decoder = new TextDecoder();
          let buffer = '';
          try {
            while (!controller.signal.aborted) {
              const { value, done } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              if (buffer.length > 256 * 1024)
                throw new Error('Access stream frame too large');
              const parsed = parseSseEvents(buffer);
              buffer = parsed.remainder;
              for (const event of parsed.events) {
                if (event.id && /^[0-9]+$/.test(event.id)) cursor = event.id;
                if (event.event !== 'credit.pool') continue;
                let envelope: unknown;
                try {
                  envelope = JSON.parse(event.data);
                } catch {
                  continue;
                }
                if (
                  typeof envelope !== 'object' ||
                  envelope === null ||
                  !('payload' in envelope)
                )
                  continue;
                const payload = envelope.payload;
                if (
                  typeof payload === 'object' &&
                  payload !== null &&
                  'modelLibraryAccessChanged' in payload &&
                  payload.modelLibraryAccessChanged === true
                )
                  notify();
              }
            }
          } finally {
            controller.signal.removeEventListener('abort', cancelReader);
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
          }
        } catch {
          if (controller.signal.aborted) return;
        }
        if (controller.signal.aborted) return;
        await new Promise<void>((resolve): void => {
          const aborted = (): void => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(
            (): void => {
              controller.signal.removeEventListener('abort', aborted);
              resolve();
            },
            Math.min(3000 * 2 ** attempt++, 60_000),
          );
          controller.signal.addEventListener('abort', aborted, { once: true });
        });
      }
    };
    void run().finally(stop);
  }
  const watched = subscription;
  watched.callbacks.add(onChanged);
  return (): void => {
    watched.callbacks.delete(onChanged);
    if (watched.callbacks.size === 0) watched.stop();
  };
}

let retained: {
  readonly accountKey: string;
  readonly access: ModelLibraryAccess;
} | null = null;
const retainedWork = new Map<
  string,
  { accountKey: string; access: ModelLibraryAccess }
>();

export function modelLibraryWorkOwnerKey(owner: WorkOwner): string {
  return owner.kind === 'personal' ? 'personal' : `org:${owner.organizationId}`;
}

function projectWorkModelLibraryAccess(
  accountKey: string | null,
  owner: WorkOwner,
  probe: EntitlementsSummaryProbe,
): CanopyCloudModelLibraryAccessState {
  retainedWork.forEach((value, key): void => {
    if (value.accountKey !== accountKey) retainedWork.delete(key);
  });
  if (accountKey === null) return { status: 'unknown' };
  const key = modelLibraryWorkOwnerKey(owner);
  if (probe.resolved && probe.workModelLibrary?.status === 'reported') {
    if (retainedWork.size >= 100 && !retainedWork.has(key)) {
      const first = retainedWork.keys().next();
      if (!first.done) retainedWork.delete(first.value);
    }
    retainedWork.set(key, {
      accountKey,
      access: probe.workModelLibrary.access,
    });
    return { status: 'reported', access: probe.workModelLibrary.access };
  }
  if (probe.resolved && probe.workModelLibrary?.status === 'not-reported') {
    retainedWork.delete(key);
    return { status: 'not-reported' };
  }
  const previous = retainedWork.get(key);
  return previous
    ? { status: 'retained', access: previous.access }
    : { status: 'unknown' };
}

export function modelLibraryAccountKey(
  entry: CanopyCloudAccountEntry | null | undefined,
): string | null {
  return cloudAccountIdentityKey(entry);
}

async function readAccountKey(): Promise<string | null> {
  try {
    return modelLibraryAccountKey(await loadCanopyCloudAccount());
  } catch {
    return null;
  }
}

export function projectModelLibraryAccess(
  accountKey: string | null,
  probe: EntitlementsSummaryProbe,
): CanopyCloudModelLibraryAccessState {
  if (retained !== null && retained.accountKey !== accountKey) {
    retained = null;
  }
  if (accountKey === null) return { status: 'unknown' };
  if (probe.resolved) {
    if (probe.modelLibrary.status === 'reported') {
      retained = { accountKey, access: probe.modelLibrary.access };
      return { status: 'reported', access: probe.modelLibrary.access };
    }
    if (probe.modelLibrary.status === 'not-reported') {
      retained = null;
      return { status: 'not-reported' };
    }
  }
  return retained === null
    ? { status: 'unknown' }
    : { status: 'retained', access: retained.access };
}

export async function probeEntitlementsWithModelLibrary(
  owner?: WorkOwner,
): Promise<{
  probe: EntitlementsSummaryProbe;
  modelLibrary: CanopyCloudModelLibraryAccessState;
  accountKey: string | null;
  workModelLibrary?: CanopyCloudModelLibraryAccessState;
  ownerKey?: string;
}> {
  const accountKeyAtStart = await readAccountKey();
  const probe = await probeEntitlementsSummary(owner);
  const accountKey = await readAccountKey();
  if (accountKey !== accountKeyAtStart) {
    if (retained !== null && retained.accountKey !== accountKey) {
      retained = null;
    }
    retainedWork.clear();
    return {
      probe,
      modelLibrary: { status: 'unknown' },
      accountKey,
      ...(owner
        ? {
            workModelLibrary: { status: 'unknown' } as const,
            ownerKey: modelLibraryWorkOwnerKey(owner),
          }
        : {}),
    };
  }
  return {
    probe,
    modelLibrary: projectModelLibraryAccess(accountKey, probe),
    accountKey,
    ...(owner
      ? {
          workModelLibrary: projectWorkModelLibraryAccess(
            accountKey,
            owner,
            probe,
          ),
          ownerKey: modelLibraryWorkOwnerKey(owner),
        }
      : {}),
  };
}

export function readRetainedModelLibraryAccess(
  accountKey: string | null,
  owner?: WorkOwner,
): ModelLibraryAccess | undefined {
  if (owner) {
    const previous = retainedWork.get(modelLibraryWorkOwnerKey(owner));
    return previous?.accountKey === accountKey ? previous.access : undefined;
  }
  return retained !== null && retained.accountKey === accountKey
    ? retained.access
    : undefined;
}
