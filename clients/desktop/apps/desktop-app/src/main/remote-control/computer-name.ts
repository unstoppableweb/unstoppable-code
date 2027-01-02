import { CanopyClientError } from '@canopy/core-client';
import { remoteControlHostName } from '@canopy/core-runtime/node/remote-control-host/pairing-proof';
import {
  CORE_REMOTE_CONTROL_HOST_ERROR_CODES,
  CORE_REMOTE_CONTROL_HOST_GRANTS,
  cleanRemoteControlComputerName,
  type CanopyCallerDescriptor,
  type CoreRemoteControlHostNameResult,
} from '@canopy/protocol/canopy-core';
import type {
  RemoteControlComputerName,
  RemoteControlComputerNameProblem,
} from '@canopy/desktop-shared/types';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { logMainProcessWarn } from '../lib/main-process-logging';

const EVENTS = 'core.remoteControl.host.appName.events';
const SET = 'core.remoteControl.host.appName.set';
const LOAD_LIMIT_MS = 5_000;
const SAVE_DEADLINE_MS = 60_000;
const RECONNECT_GAPS_MS = [1_000, 2_000, 5_000, 15_000, 45_000] as const;

export interface ComputerNameClient {
  readonly signal: AbortSignal;
  readonly manifest: {
    has(kind: 'operations' | 'streams', name: string): boolean;
  };
  instruction(
    operation: typeof SET,
    params: { readonly name: string | null },
    options: { readonly metadata: { readonly deadlineAt: string } },
  ): Promise<CoreRemoteControlHostNameResult>;
  openStream(
    operation: typeof EVENTS,
    params: { readonly cursor: null },
    options: { readonly signal: AbortSignal },
  ): Promise<{
    close(): void;
    onFrame(
      listener: (
        frame:
          | {
              readonly kind: 'item';
              readonly item: CoreRemoteControlHostNameResult;
            }
          | { readonly kind: 'end' },
      ) => void,
    ): unknown;
  }>;
}

export interface AppComputerName {
  readonly shown: () => string;
  readonly state: () => RemoteControlComputerName;
  readonly loaded: () => Promise<void>;
  readonly save: (
    typed: string,
  ) => Promise<RemoteControlComputerNameProblem | null>;
  readonly onChange: (listener: () => void) => () => void;
  readonly start: () => void;
  readonly stop: () => void;
}

const owner = new AbortController();

async function daemonClient(): Promise<ComputerNameClient> {
  const { authorityId } = await getElectronDaemonFilesContext();
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:remote-control-name',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_REMOTE_CONTROL_HOST_GRANTS.appName],
  };
  const { client } = await getElectronDaemonConnections().get(
    caller,
    owner.signal,
  );
  return client;
}

function warn(message: string, error: unknown): void {
  logMainProcessWarn(`[remote-control] ${message}`, {
    kind:
      error instanceof CanopyClientError ? error.payload.kind : 'unexpected',
    code: error instanceof CanopyClientError ? error.payload.code : undefined,
  });
}

function saveProblem(error: unknown): RemoteControlComputerNameProblem {
  if (!(error instanceof CanopyClientError)) return 'unconfirmed';
  const { kind, code } = error.payload;
  if (code === CORE_REMOTE_CONTROL_HOST_ERROR_CODES.storeUnavailable)
    return 'not_saved';
  return kind === 'capability_unavailable' || kind === 'permission_denied'
    ? 'other_version'
    : 'unconfirmed';
}

export function createAppComputerName(
  connect: () => Promise<ComputerNameClient> = daemonClient,
  loadLimitMs = LOAD_LIMIT_MS,
): AppComputerName {
  const listeners = new Set<() => void>();
  let saved: Pick<RemoteControlComputerName, 'name' | 'unreadable'> = {
    name: null,
    unreadable: false,
  };
  let closeStream: (() => void) | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let limit: ReturnType<typeof setTimeout> | null = null;
  let losses = 0;
  let running = false;
  let finishLoading: () => void = () => undefined;
  const loading = new Promise<void>((resolve) => {
    finishLoading = resolve;
  });

  const apply = ({ name, problem }: CoreRemoteControlHostNameResult): void => {
    const next = { name, unreadable: problem === 'unreadable' };
    const changed =
      next.name !== saved.name || next.unreadable !== saved.unreadable;
    saved = next;
    finishLoading();
    if (changed) for (const listener of Array.from(listeners)) listener();
  };

  const lost = (): void => {
    closeStream = null;
    if (!running) return;
    const gap =
      RECONNECT_GAPS_MS[Math.min(losses, RECONNECT_GAPS_MS.length - 1)];
    losses += 1;
    retry = setTimeout(() => void follow(), gap);
    retry.unref?.();
  };

  const follow = async (): Promise<void> => {
    try {
      const client = await connect();
      if (!running) return;
      const served = client.manifest.has('streams', EVENTS);
      const handle = served
        ? await client.openStream(
            EVENTS,
            { cursor: null },
            { signal: client.signal },
          )
        : null;
      let open = true;
      const close = (): void => {
        open = false;
        client.signal.removeEventListener('abort', ended);
        handle?.close();
      };
      const ended = (): void => {
        if (!open) return;
        close();
        lost();
      };
      client.signal.addEventListener('abort', ended, { once: true });
      if (client.signal.aborted) return ended();
      if (!running) return close();
      closeStream = close;
      if (!handle) return finishLoading();
      handle.onFrame((frame) => {
        if (!open) return;
        if (frame.kind === 'end') return ended();
        losses = 0;
        apply(frame.item);
      });
    } catch (error) {
      if (losses === 0)
        warn("The computer's saved name can't be read yet", error);
      lost();
    }
  };

  return {
    shown: () => saved.name ?? remoteControlHostName(),
    state: () => ({ ...saved, hostName: remoteControlHostName() }),
    loaded: () => loading,
    async save(typed) {
      const name =
        typed.trim() === '' ? null : cleanRemoteControlComputerName(typed);
      if (name === null && typed.trim() !== '') return 'not_accepted';
      let client: ComputerNameClient;
      try {
        client = await connect();
      } catch (error) {
        warn("The computer's name couldn't be sent", error);
        return 'unreachable';
      }
      if (!client.manifest.has('operations', SET)) return 'other_version';
      try {
        const deadlineAt = new Date(
          Date.now() + SAVE_DEADLINE_MS,
        ).toISOString();
        apply(
          await client.instruction(SET, { name }, { metadata: { deadlineAt } }),
        );
        return null;
      } catch (error) {
        warn("The computer's name wasn't confirmed as saved", error);
        return saveProblem(error);
      }
    },
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    start() {
      if (running) return;
      running = true;
      limit = setTimeout(finishLoading, loadLimitMs);
      limit.unref?.();
      void follow();
    },
    stop() {
      running = false;
      if (retry) clearTimeout(retry);
      if (limit) clearTimeout(limit);
      finishLoading();
      closeStream?.();
      closeStream = null;
    },
  };
}
