import { EventEmitter } from 'node:events';
import {
  createTerminalOutputDemand,
  type TerminalOutputDemand,
} from '../../output-demand';
import {
  createTerminalWindowAdmission,
  wireTerminalOutputDemand,
  type TerminalWindowAdmission,
  type TerminalWindowAdmissionPort,
  type TerminalWindowContents,
} from '../../window-admission';

type Call = { operation: string; params: Record<string, unknown> };

interface PreGrantRelay {
  readonly calls: Call[];
  readonly contents: () => TerminalWindowContents & EventEmitter;
  readonly compose: () => {
    admission: TerminalWindowAdmission;
    demand: TerminalOutputDemand;
    changes: (string | undefined)[];
    wants: (terminalId: string) => boolean;
  };
  readonly holdGrant: () => (landed: boolean) => void;
  readonly granted: () => boolean;
  readonly settled: (done: () => boolean) => Promise<void>;
}

export function setUpPreGrantRelay(
  admitsWindows: () => boolean = () => true,
): PreGrantRelay {
  const calls: Call[] = [];
  let grantGate: Promise<void> | undefined;

  const contents = (): TerminalWindowContents & EventEmitter => {
    const emitter = new EventEmitter() as TerminalWindowContents & EventEmitter;
    Object.assign(emitter, { isDestroyed: () => false });
    return emitter;
  };

  const daemonSession = (): unknown => {
    const controller = new AbortController();
    const client = {
      manifest: {
        has: (): boolean => admitsWindows(),
        schemaRevisions: new Map([['worker.terminal.create', 2]]),
      },
      identity: { runtimeId: 'runtime-1', daemonEpoch: 1 },
      signal: controller.signal,
      instruction: async (
        operation: string,
        params: Record<string, unknown>,
      ): Promise<unknown> => {
        calls.push({ operation, params });
        if (operation === 'core.client.window.issue')
          return {
            ticketId: `ticket-${calls.length}`,
            secret: 'secret',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          };
        if (operation === 'core.client.window.grant') {
          await (grantGate ?? Promise.resolve());
          return { grantId: `grant-${calls.length}` };
        }
        return { revoked: true };
      },
    };
    return {
      client,
      signal: controller.signal,
      lease: {
        register: (
          _name: string,
          listener: (lease: { leaseId: string }, connected: unknown) => void,
        ) => listener({ leaseId: 'lease-1' }, client),
      },
    };
  };

  const compose = (): {
    admission: TerminalWindowAdmission;
    demand: TerminalOutputDemand;
    changes: (string | undefined)[];
    wants: (terminalId: string) => boolean;
  } => {
    const demand = createTerminalOutputDemand({
      classicListening: () => false,
    });
    let id = 0;
    const wiring = wireTerminalOutputDemand(() => admission, demand);
    const admission = createTerminalWindowAdmission({
      session: () => Promise.resolve(daemonSession()),
      latched: () => false,
      endpointOf: () => ({
        kind: 'socket',
        path: '/tmp/canopyd.sock',
        auth: { secret: 's', dataRootHash: '0'.repeat(64) },
      }),
      terminal: (terminalId: string) => ({
        scope: { kind: 'worktree', projectId: 'p', worktreeId: 'w' },
        session: {
          id: terminalId,
          projectId: 'p',
          worktreeId: 'w',
          kind: 'shell',
        },
      }),
      createId: () => `id-${++id}`,
      log: () => undefined,
      granting: wiring.granting,
      windowReset: wiring.windowReset,
    } as unknown as TerminalWindowAdmissionPort);
    const changes: (string | undefined)[] = [];
    demand.onChange((terminalId) => changes.push(terminalId));
    const wants = (terminalId: string): boolean =>
      demand.wants(terminalId, wiring.readsDirectly);
    return { admission, demand, changes, wants };
  };

  const holdGrant = (): ((landed: boolean) => void) => {
    let settle: (landed: boolean) => void = () => undefined;
    grantGate = new Promise<void>((resolve, reject) => {
      settle = (landed): void =>
        landed ? resolve() : reject(new Error('grant refused'));
    });
    return settle;
  };

  const granted = (): boolean =>
    calls.some(({ operation }) => operation === 'core.client.window.grant');

  async function settled(done: () => boolean): Promise<void> {
    for (let turn = 0; turn < 50 && !done(); turn += 1)
      await new Promise((resolve) => setImmediate(resolve));
  }

  beforeEach(() => {
    calls.length = 0;
    grantGate = undefined;
  });

  return { calls, contents, compose, holdGrant, granted, settled };
}
