import type { WebContents } from 'electron';
import type { CanopyClientEndpoint } from '@canopy/core-client/node';
import type {
  CanopyWorkspaceScope,
  CoreClientWindowIssueResult,
  CoreClientWindowRevokeParams,
  CoreClientWindowRight,
} from '@canopy/protocol/canopy-core';
import type { TerminalSession } from '@canopy/protocol/terminal';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type {
  TerminalWindowConnectResponse,
  TerminalWindowRouteResponse,
} from '@canopy/desktop-shared/types';
import type { ElectronDaemonSession } from '../canopy-runtime/electron-daemon-connection';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { keepsTerminalRecords } from './record-client';
import type { TerminalOutputDemand } from './output-demand';

export type TerminalWindowSurface = 'main' | 'orchestrator';

const WINDOW_LABELS: Readonly<Record<TerminalWindowSurface, string>> = {
  main: 'Desktop window',
  orchestrator: 'Orchestrator window',
};

const WINDOW_OPERATIONS = [
  'core.client.window.issue',
  'core.client.window.grant',
  'core.client.window.revoke',
  'core.events.unsubscribe',
] as const;

export function admitsTerminalWindows(
  session: Pick<ElectronDaemonClient, 'manifest'>,
): boolean {
  return (
    WINDOW_OPERATIONS.every((operation) =>
      session.manifest.has('operations', operation),
    ) && keepsTerminalRecords(session)
  );
}

export function terminalWindowRights(
  session: Pick<TerminalSession, 'kind'>,
): readonly CoreClientWindowRight[] {
  return session.kind === undefined || session.kind === 'shell'
    ? ['attach', 'write', 'resize']
    : ['attach', 'resize'];
}

function shows(surface: TerminalWindowSurface, projectId: string): boolean {
  return surface === 'main' || isBotProjectId(projectId);
}

export type TerminalWindowContents = Pick<
  WebContents,
  'isDestroyed' | 'on' | 'removeListener'
>;

export interface TerminalWindowTarget {
  readonly scope: CanopyWorkspaceScope;
  readonly session: TerminalSession;
}

export interface TerminalWindowAdmissionPort {
  readonly session: () => Promise<ElectronDaemonSession<ElectronDaemonClient>>;
  readonly latched: () => boolean;
  readonly endpointOf: (
    client: Pick<ElectronDaemonClient, 'identity'>,
  ) => CanopyClientEndpoint | undefined;
  readonly terminal: (terminalId: string) => TerminalWindowTarget | null;
  readonly createId: () => string;
  readonly log: (message: string, details: Record<string, unknown>) => void;
  readonly granting?: (terminalId: string) => void;
  readonly windowReset?: (contents: object) => void;
}

interface AdmittedWindow {
  readonly surface: TerminalWindowSurface;
  instanceId: string;
  page: number;
  readonly grants: Map<string, readonly CoreClientWindowRight[]>;
  readonly granting: Set<string>;
  readonly detach: () => void;
}

export interface TerminalWindowAdmission {
  connect(
    contents: TerminalWindowContents,
    surface: TerminalWindowSurface,
    terminalId?: string,
  ): Promise<TerminalWindowConnectResponse | null>;
  reconnect(
    contents: TerminalWindowContents,
    surface: TerminalWindowSurface,
  ): Promise<TerminalWindowConnectResponse | null>;
  route(
    contents: TerminalWindowContents,
    surface: TerminalWindowSurface,
    terminalId: string,
  ): Promise<TerminalWindowRouteResponse | null>;
  release(
    contents: TerminalWindowContents,
    surface: TerminalWindowSurface,
    terminalId: string,
  ): void;
  reads(target: object, terminalId: string): boolean;
  takesOver(target: object, terminalId: string): boolean;
  revokeTerminal(terminalId: string): void;
}

export function wireTerminalOutputDemand(
  admission: () => Pick<TerminalWindowAdmission, 'takesOver'>,
  demand: Pick<TerminalOutputDemand, 'changed' | 'forgetTarget'>,
): {
  readonly granting: (terminalId: string) => void;
  readonly readsDirectly: (target: object, terminalId: string) => boolean;
  readonly windowReset: (contents: object) => void;
} {
  return {
    granting: (terminalId) => demand.changed(terminalId),
    windowReset: (contents) => demand.forgetTarget(contents),
    readsDirectly: (target, terminalId) =>
      admission().takesOver(target, terminalId),
  };
}

const REGISTRATION = 'terminal-windows';

export function createTerminalWindowAdmission(
  port: TerminalWindowAdmissionPort,
): TerminalWindowAdmission {
  const windows = new Map<object, AdmittedWindow>();
  const registered = new WeakSet<object>();
  let active: ElectronDaemonSession<ElectronDaemonClient> | undefined;
  let leaseId: string | undefined;

  const warn = (message: string, error: unknown): void =>
    port.log(message, {
      reason: error instanceof Error ? error.name : 'error',
    });

  const liveClient = (): ElectronDaemonClient | null => {
    const session = active;
    if (!session || session.signal.aborted) return null;
    try {
      return session.client;
    } catch {
      return null;
    }
  };

  const undelivered = new Map<string, CoreClientWindowRevokeParams>();

  const hold = (params: CoreClientWindowRevokeParams): void => {
    undelivered.set(
      `${params.windowInstanceId}\0${params.terminalId ?? ''}`,
      params,
    );
  };

  const send = (
    client: ElectronDaemonClient,
    params: CoreClientWindowRevokeParams,
  ): void => {
    void client
      .instruction('core.client.window.revoke', params)
      .catch((error: unknown) => {
        if (client.signal.aborted) hold(params);
        warn('Could not revoke a window terminal grant.', error);
      });
  };

  const flush = (client: ElectronDaemonClient): void => {
    const held = Array.from(undelivered.values());
    undelivered.clear();
    for (const params of held) send(client, params);
  };

  const revoke = (windowInstanceId: string, terminalId?: string): void => {
    const params: CoreClientWindowRevokeParams = {
      windowInstanceId,
      ...(terminalId !== undefined && { terminalId }),
    };
    const client = liveClient();
    if (!client) {
      if (active && !active.signal.aborted) hold(params);
      return;
    }
    flush(client);
    send(client, params);
  };

  const resetWindow = (window: AdmittedWindow): void => {
    revoke(window.instanceId);
    window.grants.clear();
    window.instanceId = port.createId();
    window.page += 1;
  };

  const admitted = (
    contents: TerminalWindowContents,
    surface: TerminalWindowSurface,
  ): AdmittedWindow => {
    const existing = windows.get(contents);
    if (existing?.surface === surface) return existing;
    if (existing) {
      resetWindow(existing);
      existing.detach();
      windows.delete(contents);
    }
    const reset = (): void => {
      const window = windows.get(contents);
      if (window) resetWindow(window);
      port.windowReset?.(contents);
    };
    const destroyed = (): void => {
      const window = windows.get(contents);
      if (!window) return;
      revoke(window.instanceId);
      window.detach();
      windows.delete(contents);
    };
    contents.on('did-navigate', reset);
    contents.on('render-process-gone', reset);
    contents.on('destroyed', destroyed);
    const window: AdmittedWindow = {
      surface,
      instanceId: port.createId(),
      page: 0,
      grants: new Map(),
      granting: new Set(),
      detach: (): void => {
        contents.removeListener('did-navigate', reset);
        contents.removeListener('render-process-gone', reset);
        contents.removeListener('destroyed', destroyed);
      },
    };
    windows.set(contents, window);
    return window;
  };

  const regrant = (
    window: AdmittedWindow,
    client: ElectronDaemonClient,
  ): void => {
    for (const [terminalId, rights] of Array.from(window.grants)) {
      if (port.terminal(terminalId) === null) {
        window.grants.delete(terminalId);
        continue;
      }
      const instanceId = window.instanceId;
      void client
        .instruction('core.client.window.grant', {
          windowInstanceId: instanceId,
          terminalId,
          rights: [...rights],
        })
        .catch((error: unknown) => {
          if (
            window.instanceId === instanceId &&
            window.grants.get(terminalId) === rights
          )
            window.grants.delete(terminalId);
          warn('Could not re-grant a window terminal.', error);
        });
    }
  };

  const leaseChanged = (next: string, client: ElectronDaemonClient): void => {
    const previous = leaseId;
    leaseId = next;
    if (previous === undefined || previous === next) return;
    undelivered.clear();
    for (const window of windows.values()) {
      window.instanceId = port.createId();
      regrant(window, client);
    }
  };

  const dropGrant = (window: AdmittedWindow, terminalId: string): void => {
    if (window.grants.delete(terminalId)) revoke(window.instanceId, terminalId);
  };

  const shown = (
    surface: TerminalWindowSurface,
    terminalId: string,
  ): TerminalWindowTarget | null => {
    const target = port.terminal(terminalId);
    return target && shows(surface, target.session.projectId) ? target : null;
  };

  const sessionForWindows = async (): Promise<ElectronDaemonClient | null> => {
    if (port.latched()) return null;
    let session: ElectronDaemonSession<ElectronDaemonClient>;
    let client: ElectronDaemonClient;
    try {
      session = await port.session();
      client = session.client;
    } catch {
      return null;
    }
    if (!admitsTerminalWindows(client)) return null;
    active = session;
    if (!registered.has(session)) {
      registered.add(session);
      session.lease.register(REGISTRATION, (lease, connected) => {
        leaseChanged(lease.leaseId, connected);
      });
    }
    flush(client);
    return client;
  };

  const issueTicket = async (
    contents: TerminalWindowContents,
    surface: TerminalWindowSurface,
  ): Promise<TerminalWindowConnectResponse | null> => {
    const client = await sessionForWindows();
    if (!client || contents.isDestroyed()) return null;
    const endpoint = port.endpointOf(client);
    if (!endpoint || endpoint.kind === 'inMemory') return null;
    const window = admitted(contents, surface);
    const instanceId = window.instanceId;
    let issued: CoreClientWindowIssueResult;
    try {
      issued = await client.instruction('core.client.window.issue', {
        windowInstanceId: instanceId,
        label: WINDOW_LABELS[surface],
        _meta: { idempotencyKey: port.createId() },
      });
    } catch (error) {
      warn('Could not issue a window terminal ticket.', error);
      return null;
    }
    if (windows.get(contents) !== window || window.instanceId !== instanceId) {
      revoke(instanceId);
      return null;
    }
    return {
      windowInstanceId: instanceId,
      endpoint: {
        kind: endpoint.kind,
        path: endpoint.path,
        auth: {
          secret: endpoint.auth.secret,
          dataRootHash: endpoint.auth.dataRootHash,
        },
        ...(endpoint.maxFrameBytes !== undefined && {
          maxFrameBytes: endpoint.maxFrameBytes,
        }),
      },
      runtime: {
        runtimeId: client.identity.runtimeId,
        daemonEpoch: client.identity.daemonEpoch,
      },
      ticket: { ticketId: issued.ticketId, secret: issued.secret },
      expiresAt: issued.expiresAt,
    };
  };

  return {
    async connect(contents, surface, terminalId) {
      if (contents.isDestroyed()) return null;
      if (terminalId !== undefined && !shown(surface, terminalId)) return null;
      return issueTicket(contents, surface);
    },

    async reconnect(contents, surface) {
      const window = windows.get(contents);
      if (window?.surface !== surface || contents.isDestroyed()) return null;
      const reading = Array.from(window.grants.keys()).some(
        (terminalId) => shown(surface, terminalId) !== null,
      );
      return reading ? issueTicket(contents, surface) : null;
    },

    async route(contents, surface, terminalId) {
      const window = windows.get(contents);
      if (!window || window.surface !== surface || contents.isDestroyed())
        return null;
      const target = shown(surface, terminalId);
      if (!target) return null;
      const { page } = window;
      const client = await sessionForWindows();
      if (windows.get(contents) !== window || window.page !== page) return null;
      if (!client) {
        dropGrant(window, terminalId);
        return null;
      }
      const rights = terminalWindowRights(target.session);
      const instanceId = window.instanceId;
      window.grants.set(terminalId, rights);
      window.granting.add(terminalId);
      port.granting?.(terminalId);
      try {
        await client.instruction('core.client.window.grant', {
          windowInstanceId: instanceId,
          terminalId,
          rights: [...rights],
        });
      } catch (error) {
        if (window.grants.get(terminalId) === rights)
          window.grants.delete(terminalId);
        warn('Could not grant a window terminal.', error);
        return null;
      } finally {
        window.granting.delete(terminalId);
      }
      if (window.grants.get(terminalId) !== rights) {
        if (window.instanceId === instanceId) revoke(instanceId, terminalId);
        return null;
      }
      if (window.instanceId !== instanceId) {
        dropGrant(window, terminalId);
        return null;
      }
      return {
        scope: target.scope,
        terminalId,
        rights,
        session: target.session,
      };
    },

    release(contents, surface, terminalId) {
      const window = windows.get(contents);
      if (window?.surface === surface) dropGrant(window, terminalId);
    },

    reads(target, terminalId) {
      const window = windows.get(target);
      return (
        window !== undefined &&
        window.grants.has(terminalId) &&
        !window.granting.has(terminalId)
      );
    },

    takesOver(target, terminalId) {
      return windows.get(target)?.grants.has(terminalId) === true;
    },

    revokeTerminal(terminalId) {
      for (const window of windows.values()) {
        if (!window.grants.delete(terminalId)) continue;
        revoke(window.instanceId, terminalId);
      }
    },
  };
}
