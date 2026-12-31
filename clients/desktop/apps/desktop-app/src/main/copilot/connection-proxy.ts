import type { CopilotModelEntry } from '@canopy/execution-engine/types/copilot-models';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import {
  COPILOT_VAULT_REFUSAL_CODES,
  type CopilotVaultRepair,
} from '@canopy/desktop-shared/lib/copilot-vault-refusals';
import type { CopilotRecipientHandle } from '@canopy/desktop-shared/node/copilot/recipient-handle';
import type {
  CopilotAccount,
  CopilotAccountUsage,
  CopilotConnectionStatus,
} from '@canopy/desktop-shared/types/copilot-connection';
import { randomUUID } from 'node:crypto';
import type {
  WorkerAgentCopilotSignInAnswer,
  WorkerAgentCopilotSignInRefusal,
} from '@canopy/protocol/canopy-core';
import type {
  CopilotLentAccess,
  ManagedCopilotRuntimeOptions,
} from './legacy-connection';
import {
  COPILOT_VAULT_TURN_FIELDS,
  copilotVaultFieldsCovered,
  type CopilotVaultFieldCoverage,
} from '@canopy/desktop-shared/node/copilot/consumer-transport';
import { handleCopilotTurnCleanupError } from '@canopy/copilot-recipient/turn-cleanup';
import { invalidateCopilotRuntimeAvailability } from './runtime-availability';

export const COPILOT_VAULT_OPEN_FIELDS = {
  owner: { importAdmission: 'published', disposition: 'parity' },
  signal: {
    importAdmission: 'published',
    disposition: 'parity',
    renewalCases: ['slow-open'],
  },
  cwd: { importAdmission: 'published', disposition: 'parity' },
  workspaceId: { importAdmission: 'published', disposition: 'parity' },
  executionKind: { importAdmission: 'published', disposition: 'parity' },
  restrictedEnvironment: {
    importAdmission: 'published',
    disposition: 'parity',
  },
  environment: { importAdmission: 'published', disposition: 'parity' },
  purpose: {
    importAdmission: 'published',
    disposition: 'bounded',
    accepts: (value: unknown): boolean =>
      value === 'session' || value === 'models' || value === 'quota',
  },
  requireAccount: {
    importAdmission: 'published',
    disposition: 'bounded',
    accepts: (value: unknown): boolean => value === true,
  },
} satisfies Record<
  keyof Parameters<CopilotConnectionBackend['openManagedCopilotRuntime']>[0],
  CopilotVaultFieldCoverage
>;

export class CopilotVaultUnavailableError extends Error {
  readonly code = 'unavailable';
  readonly repair?: CopilotVaultRepair;
  readonly payload?: CanopyErrorPayload;
  constructor(repair?: { kind: CopilotVaultRepair; message: string }) {
    super(repair?.message ?? 'Copilot runtime is unavailable.');
    this.name = 'CopilotVaultUnavailableError';
    if (!repair) return;
    this.repair = repair.kind;
    this.payload = {
      kind: 'unavailable',
      code: COPILOT_VAULT_REFUSAL_CODES[repair.kind],
      message: repair.message,
      retry: {
        kind:
          repair.kind === 'take-over-background-service'
            ? 'same_request'
            : 'never',
      },
    };
  }
}
export interface CopilotConnectionBackend {
  copilotConnectionStatus(
    this: void,
    options?: { allowPreferenceRecovery?: boolean },
  ): Promise<CopilotConnectionStatus>;
  openManagedCopilotRuntime(
    this: void,
    options: ManagedCopilotRuntimeOptions,
  ): Promise<CopilotRecipientHandle>;
  admitCopilotAccountChange?(this: void, signal: AbortSignal): Promise<void>;
  connectCopilot(
    this: void,
    signal: AbortSignal,
    progress: (status: CopilotConnectionStatus) => void,
    changeAccount?: boolean,
  ): Promise<CopilotConnectionStatus>;
  disconnectCopilot(this: void): Promise<void>;
  listCopilotModels(
    this: void,
    signal: AbortSignal,
  ): Promise<CopilotModelEntry[]>;
  readCopilotAccountUsage(
    this: void,
    signal: AbortSignal,
  ): Promise<CopilotAccountUsage>;
  revokeCopilotRuntimes(this: void): Promise<void>;
  shutdownCopilotRuntimes(this: void): Promise<void>;
  recoverCopilotAtStartup(this: void): Promise<void>;
  lendCopilotAccess?(
    this: void,
    signal: AbortSignal,
  ): Promise<CopilotLentAccess | null>;
  copilotLendState?(
    this: void,
  ): Promise<'ready' | Exclude<WorkerAgentCopilotSignInRefusal, 'moved'>>;
}

type CopilotLendAnswer = Extract<
  WorkerAgentCopilotSignInAnswer,
  { state: 'lent' | 'unavailable' }
>;

export interface CopilotConnectionProxy extends Omit<
  CopilotConnectionBackend,
  'copilotLendState' | 'lendCopilotAccess'
> {
  lendCopilotSignIn(
    this: void,
    signal: AbortSignal,
  ): Promise<CopilotLendAnswer>;
  checkCopilotSignIn(
    this: void,
  ): Promise<'ready' | WorkerAgentCopilotSignInRefusal>;
  holdCopilotSignIn(
    this: void,
    generation: string,
    signal: AbortSignal,
  ): Promise<void>;
  getCopilotAccountGeneration(this: void): number;
  assertCopilotConnectionGeneration(this: void, expected: number): void;
  readCopilotAccount(this: void): Promise<CopilotAccount | null>;
  assertCopilotModelAvailable(
    this: void,
    model: string | undefined,
    signal?: AbortSignal,
  ): Promise<CopilotModelEntry>;
  resetCopilotShutdownForTests(this: void): void;
  busy(this: void): boolean;
}

function withActivity(
  proxy: Omit<CopilotConnectionProxy, 'busy'>,
): CopilotConnectionProxy {
  let active = 0;
  async function counted<T>(work: () => Promise<T>): Promise<T> {
    active += 1;
    try {
      return await work();
    } finally {
      active -= 1;
    }
  }
  return {
    ...proxy,
    busy: () => active > 0,
    async openManagedCopilotRuntime(options) {
      active += 1;
      let opening = true;
      const opened = (): void => {
        if (!opening) return;
        opening = false;
        active -= 1;
      };
      let runtime: CopilotRecipientHandle;
      try {
        runtime = await proxy.openManagedCopilotRuntime(options);
      } catch (error) {
        opened();
        throw error;
      }
      const handle: CopilotRecipientHandle = {
        account: runtime.account,
        generation: runtime.generation,
        runTurn: (request) =>
          counted(() => {
            opened();
            return runtime.runTurn(request);
          }),
        listModels: (signal) => runtime.listModels(signal),
        getQuota: (signal) => runtime.getQuota(signal),
        close: () => {
          opened();
          return runtime.close();
        },
      };
      return Object.freeze(handle);
    },
    connectCopilot: (signal, progress, changeAccount) =>
      counted(() => proxy.connectCopilot(signal, progress, changeAccount)),
    disconnectCopilot: () => counted(() => proxy.disconnectCopilot()),
    holdCopilotSignIn: (generation, signal) =>
      counted(() => proxy.holdCopilotSignIn(generation, signal)),
  };
}

export function createCopilotConnectionProxy(options: {
  legacy: CopilotConnectionBackend;
  selected(): Promise<boolean>;
  moving?(): boolean;
  vault(): CopilotConnectionBackend;
  shutdownVault?(): Promise<void>;
  firstVaultSetup?: {
    admit(): Promise<boolean>;
    settle(): Promise<void>;
  };
}): CopilotConnectionProxy {
  let selected = false;
  let generation = 0;
  let shutdown = false;
  let stopping: Promise<void> | undefined;
  let transitioning: Promise<void> | undefined;
  const handles = new Set<() => Promise<void>>();
  const lender = randomUUID();
  const holds = new Set<() => void>();
  const lentGeneration = (): string => `${lender}:${String(generation)}`;
  function advance(): void {
    generation++;
    for (const release of Array.from(holds)) release();
  }
  function assert(expected: number): void {
    if (shutdown || expected !== generation)
      throw new Error('Copilot connection was revoked.');
  }
  async function revoke(): Promise<void> {
    advance();
    await Promise.allSettled([...handles].map((close) => close()));
    await options.legacy.revokeCopilotRuntimes();
    if (selected) await options.vault().revokeCopilotRuntimes();
  }
  function select(): void {
    if (selected) return;
    selected = true;
    advance();
    transitioning = Promise.allSettled(
      [...handles].map((close) => close()),
    ).then(() => options.legacy.revokeCopilotRuntimes());
  }
  let firstSetup: { abort: AbortController; done: Promise<void> } | undefined;
  async function supersedeFirstSetup(): Promise<void> {
    const running = firstSetup;
    running?.abort.abort();
    await running?.done;
  }
  function claimFirstSetup(): {
    signal: AbortSignal;
    superseded: Promise<void>;
    release(): void;
  } {
    const superseded = supersedeFirstSetup();
    const abort = new AbortController();
    let resolve = (): void => undefined;
    const claim = {
      abort,
      done: new Promise<void>((settle) => {
        resolve = settle;
      }),
    };
    firstSetup = claim;
    return {
      signal: abort.signal,
      superseded,
      release(): void {
        if (firstSetup === claim) firstSetup = undefined;
        resolve();
      },
    };
  }
  async function admittedVaultSetup(): Promise<
    CopilotConnectionBackend | undefined
  > {
    if (!options.firstVaultSetup) return undefined;
    try {
      return (await options.firstVaultSetup.admit())
        ? options.vault()
        : undefined;
    } catch {
      return undefined;
    }
  }
  async function backend(): Promise<CopilotConnectionBackend> {
    if (shutdown) throw new CopilotVaultUnavailableError();
    let durable: boolean;
    try {
      durable = await options.selected();
    } catch {
      invalidateCopilotRuntimeAvailability();
      throw new CopilotVaultUnavailableError();
    }
    if (durable) select();
    await transitioning;
    if (shutdown) throw new CopilotVaultUnavailableError();
    return selected ? options.vault() : options.legacy;
  }
  return withActivity({
    getCopilotAccountGeneration: (): number => generation,
    assertCopilotConnectionGeneration: assert,
    async copilotConnectionStatus(options) {
      return (await backend()).copilotConnectionStatus(options);
    },
    async lendCopilotSignIn(signal): Promise<CopilotLendAnswer> {
      const source = await backend();
      const epoch = generation;
      if (selected || !source.lendCopilotAccess)
        return { state: 'unavailable', reason: 'moved' };
      const access = await source.lendCopilotAccess(signal);
      signal.throwIfAborted();
      assert(epoch);
      if (!access) return { state: 'unavailable', reason: 'signed_out' };
      const { host, id, login } = access.account;
      return {
        state: 'lent',
        accessToken: access.accessToken,
        expiresAtMs: access.expiresAt,
        account: { host, id, login },
        generation: lentGeneration(),
      };
    },
    async checkCopilotSignIn() {
      if (options.moving?.()) return 'moving';
      const source = await backend();
      return selected || !source.copilotLendState
        ? 'moved'
        : source.copilotLendState();
    },
    holdCopilotSignIn: (held, signal) =>
      new Promise<void>((resolve) => {
        const release = (): void => {
          holds.delete(release);
          signal.removeEventListener('abort', release);
          resolve();
        };
        holds.add(release);
        signal.addEventListener('abort', release, { once: true });
        if (shutdown || signal.aborted || held !== lentGeneration()) release();
      }),
    async readCopilotAccount(): Promise<CopilotAccount | null> {
      return (
        (await (await backend()).copilotConnectionStatus()).account ?? null
      );
    },
    async openManagedCopilotRuntime(
      input: ManagedCopilotRuntimeOptions,
    ): Promise<CopilotRecipientHandle> {
      const entryGeneration = generation;
      const alreadySelected = selected;
      const source = await backend();
      const epoch = entryGeneration + (!alreadySelected && selected ? 1 : 0);
      assert(epoch);
      const vaultSelected = selected;
      if (
        vaultSelected &&
        !copilotVaultFieldsCovered(input, COPILOT_VAULT_OPEN_FIELDS)
      )
        throw new CopilotVaultUnavailableError();
      const abort = new AbortController();
      const signal = AbortSignal.any([input.signal, abort.signal]);
      let runtime: CopilotRecipientHandle | undefined;
      let closing: Promise<void> | undefined;
      const close = (): Promise<void> => {
        abort.abort();
        const owned = runtime;
        if (!owned) return Promise.resolve();
        closing ??= Promise.resolve()
          .then(() => owned.close())
          .finally(() => handles.delete(close));
        return closing;
      };
      handles.add(close);
      try {
        runtime = await source.openManagedCopilotRuntime({ ...input, signal });
        assert(epoch);
        signal.throwIfAborted();
        const owned = runtime;
        async function admitted<T>(operation: () => Promise<T>): Promise<T> {
          assert(epoch);
          signal.throwIfAborted();
          const result = await operation();
          assert(epoch);
          signal.throwIfAborted();
          return result;
        }
        const handle: CopilotRecipientHandle = {
          account: owned.account,
          generation: epoch,
          close,
          runTurn: async (request) => {
            let failed = true;
            try {
              const result = await admitted(() => {
                if (
                  vaultSelected &&
                  !copilotVaultFieldsCovered(request, COPILOT_VAULT_TURN_FIELDS)
                )
                  throw new CopilotVaultUnavailableError();
                return owned.runTurn({
                  ...request,
                  signal: AbortSignal.any([signal, request.signal]),
                });
              });
              failed = false;
              return result;
            } finally {
              try {
                await close();
              } catch (error) {
                handleCopilotTurnCleanupError(error, failed);
              }
            }
          },
          listModels: (requestSignal) =>
            admitted(() =>
              owned.listModels(AbortSignal.any([signal, requestSignal])),
            ),
          getQuota: (requestSignal) =>
            admitted(() =>
              owned.getQuota(AbortSignal.any([signal, requestSignal])),
            ),
        };
        return Object.freeze(handle);
      } catch (error) {
        try {
          await close();
        } catch (cleanupError) {
          handleCopilotTurnCleanupError(cleanupError, true);
        } finally {
          handles.delete(close);
        }
        throw error;
      }
    },
    async connectCopilot(
      signal: AbortSignal,
      progress: (status: CopilotConnectionStatus) => void,
      changeAccount = false,
    ) {
      const claim = claimFirstSetup();
      try {
        await claim.superseded;
        const routed = await backend();
        const setup =
          !changeAccount && !selected ? await admittedVaultSetup() : undefined;
        if (!setup) claim.release();
        const source = setup ?? routed;
        if (changeAccount) await source.admitCopilotAccountChange?.(signal);
        await revoke();
        const result = await source.connectCopilot(
          setup ? AbortSignal.any([signal, claim.signal]) : signal,
          progress,
          changeAccount,
        );
        advance();
        if (setup) {
          await options.firstVaultSetup?.settle().catch(() => undefined);
          select();
          await transitioning;
        }
        return result;
      } finally {
        claim.release();
      }
    },
    async disconnectCopilot() {
      await supersedeFirstSetup();
      const source = await backend();
      await revoke();
      await source.disconnectCopilot();
    },
    async listCopilotModels(signal: AbortSignal) {
      return (await backend()).listCopilotModels(signal);
    },
    async assertCopilotModelAvailable(
      model: string | undefined,
      signal: AbortSignal = AbortSignal.timeout(45_000),
    ): Promise<CopilotModelEntry> {
      const source = await backend();
      const epoch = generation;
      const models = await source.listCopilotModels(signal);
      assert(epoch);
      const found = models.find((entry) => entry.id === model);
      if (!found)
        throw new Error(
          'This Copilot model is unavailable. Choose another Copilot model and try again.',
        );
      return found;
    },
    async readCopilotAccountUsage(signal: AbortSignal) {
      return (await backend()).readCopilotAccountUsage(signal);
    },
    revokeCopilotRuntimes: revoke,
    async recoverCopilotAtStartup() {
      return (await backend()).recoverCopilotAtStartup();
    },
    shutdownCopilotRuntimes() {
      if (stopping) return stopping;
      shutdown = true;
      advance();
      stopping = Promise.allSettled([
        options.legacy.shutdownCopilotRuntimes(),
        ...(options.shutdownVault
          ? [options.shutdownVault()]
          : selected
            ? [options.vault().shutdownCopilotRuntimes()]
            : []),
        ...[...handles].map((close) => close()),
      ]).then(() => undefined);
      return stopping;
    },
    resetCopilotShutdownForTests(): void {
      shutdown = false;
      stopping = undefined;
    },
  });
}
