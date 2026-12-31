import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  readCloudAccountAccess,
  type DaemonCloudAccountServices,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type { FeatureFlagEvaluator } from '@canopy/core-runtime/node/feature-flag';
import {
  CORE_FEATURE_FLAG_LABS_INSTRUCTION_DEFINITIONS as INSTRUCTIONS,
  CORE_FEATURE_FLAG_LABS_QUERY_DEFINITIONS as QUERIES,
  CORE_FEATURE_FLAG_LABS_STREAM_DEFINITIONS as STREAMS,
  FEATURE_FLAG_ERROR_CODES,
} from '@canopy/protocol/canopy-core';
import { LABS_EXPERIMENTS_VERSION_HEADER } from '@canopy/protocol/experiments';
import {
  LabsExperimentError,
  LabsExperimentsService,
  createLabsStorage,
  type LabsAccountSession,
  type LabsStorage,
  type LabsExperimentsDependencies,
} from '@canopy/core-runtime/node/labs';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { trackDesktopLocalSandboxAvailabilityWrite } from '@canopy/core-platform/local-sandbox/labs-choice';
import { noteDesktopLocalSandboxChoices } from '@canopy/core-platform/local-sandbox/labs-choice-cache';
import {
  LocalSandboxStateError,
  readSandboxJson,
  sandboxStateFile,
  sandboxStateOperation,
} from '@canopy/core-platform/local-sandbox/state-files';
import {
  LABS_EXPERIMENTS,
  parseLabsExperimentFixtures,
  validateLabsExperiments,
  type LabsExperiment,
} from '@canopy/desktop-shared/lib/labs-experiments';

export { LabsExperimentsService };
declare const __CANOPY_E2E__: boolean | undefined;

export function labsExperimentRegistry(): readonly LabsExperiment[] {
  if (
    typeof __CANOPY_E2E__ !== 'undefined' &&
    __CANOPY_E2E__ &&
    process.env.CANOPY_E2E_LABS_EXPERIMENTS
  )
    return [
      ...LABS_EXPERIMENTS,
      ...parseLabsExperimentFixtures(
        JSON.parse(process.env.CANOPY_E2E_LABS_EXPERIMENTS),
      ),
    ];
  return LABS_EXPERIMENTS;
}

type Session = LabsAccountSession & {
  accountId?: string;
  credential?: string;
  /** The account targeting is built for: a credentialed guest's too. */
  targetingAccountId?: string;
};
type Snapshot = ReturnType<LabsExperimentsService['getSnapshot']>;
const LOCAL = { scope: 'local', signedIn: false, ready: true };
/** Before custody is read: signed in but not ready, so nothing is offered. */
const UNREAD = { scope: 'unresolved', signedIn: true, ready: false };
const CHOICES = '/api/v1/experiments/choices';
const REFUSAL_KINDS = {
  invalid_payload: 'invalid_argument',
  missing_capability: 'failed_precondition',
  surface_unavailable: 'unavailable',
} as const;
/** A Cloud answer other than a 2xx (null: refused or unreachable). */
class LabsCloudError extends Error {
  constructor(readonly status: number | null) {
    super(`Experiment choices request failed (${status ?? 'refused'}).`);
  }
}
/** core-runtime's Labs store over core-platform's generic host primitives. */
export function createDaemonLabsStorage(dataRoot: string): LabsStorage {
  return createLabsStorage(dataRoot, {
    flushDirectory: async (dir) => {
      await flushDirectory(dir);
    },
    sandbox: {
      operation: sandboxStateOperation,
      stateFile: sandboxStateFile,
      readJson: readSandboxJson,
      invalid: (message) =>
        new LocalSandboxStateError('invalid_sandbox_state', message),
      isInvalid: (error) =>
        error instanceof LocalSandboxStateError &&
        error.code === 'invalid_sandbox_state',
    },
    noteChoices: noteDesktopLocalSandboxChoices,
  });
}
/** Labs on core-daemon (CAN-9905): composes the Labs store; main mirrors it. */
export function createDaemonLabsExperimentsModule(options: {
  readonly dataRoot: string;
  readonly evaluator: FeatureFlagEvaluator;
  /** The daemon's Cloud account (CAN-6997); none: a local session. */
  readonly account?: Pick<DaemonCloudAccountServices, 'requests' | 'authority'>;
  readonly cloudBaseUrl: string | null;
}): {
  module: RuntimeModule;
  service: LabsExperimentsService;
  /** Once this daemon owns the published endpoint: writes and account work. */
  start: () => void;
  /** Closes write admission at once; settles when admitted writes have. */
  settle: () => Promise<void>;
} {
  const { evaluator, account, cloudBaseUrl } = options;
  type Send = (s: Session, path: string, body?: unknown) => Promise<unknown>;
  const send: Send = async (s, path, body) => {
    const result = await account?.requests.request({
      audience: { operation: 'core.featureFlag.labs', key: randomUUID() },
      method: body === undefined ? 'GET' : 'PUT',
      path,
      headers: { [LABS_EXPERIMENTS_VERSION_HEADER]: '2' },
      ...(body !== undefined && { body }),
      ...(s.accountId !== undefined && { expectedAccountId: s.accountId }),
    });
    const status = result?.kind === 'response' ? result.status : null;
    if (status !== null && status >= 200 && status < 300) return result?.body;
    throw new LabsCloudError(status);
  };
  const { dataRoot } = options;
  const storage = createDaemonLabsStorage(dataRoot);
  // Writes wait for start(); settle() refuses any not yet admitted.
  let own: (owned: boolean) => void = () => undefined;
  const owned = new Promise<boolean>((resolve) => (own = resolve));
  const admitted = new Set<Promise<void>>();
  let [started, stopped, session] = [false, false, UNREAD as Session];
  const deps: LabsExperimentsDependencies = {
    ...storage,
    trackSandboxAvailabilityWrite: (write) =>
      trackDesktopLocalSandboxAvailabilityWrite(dataRoot, write),
    // Electron main mirrors Early access from the snapshot it receives.
    mirror: (): void => undefined,
    validateRegistry: (entries) =>
      validateLabsExperiments(entries as readonly LabsExperiment[], true),
    write: async (...args) => {
      if (!(await owned) || stopped)
        throw new Error('Labs storage is not owned.');
      const write = storage.write(...args);
      admitted.add(write);
      void write.catch(() => undefined).then(() => admitted.delete(write));
      return write;
    },
    // Live values only from targeting main published for custody's own
    // account (reduced or not); with no live context there is none to leak.
    availability: () => {
      const { custodyAccountId, ...labs } = evaluator.getLabsState();
      const answered =
        custodyAccountId === undefined
          ? labs.contextIdentity === null
          : custodyAccountId === (session.targetingAccountId ?? null);
      return {
        snapshot: evaluator.getSnapshot(),
        ...(answered ? labs : { contextIdentity: null, liveValues: {} }),
      };
    },
    fetchChoices: (s) => send(s, CHOICES),
    putChoice: (s, { experimentId, enabled }) =>
      send(s, `${CHOICES}/${encodeURIComponent(experimentId)}`, { enabled }),
    // Validated refusals of the request itself; auth failures stay pending.
    isPermanentRejection: (error) =>
      error instanceof LabsCloudError &&
      [400, 409, 413].includes(error.status ?? 0),
    diagnostic: (error) =>
      void process.stderr.write(`[labs-experiments] ${String(error)}\n`),
  };
  const service = new LabsExperimentsService(
    deps,
    UNREAD,
    labsExperimentRegistry(),
  );
  /** The custody failure last logged, so each backoff pass stays quiet. */
  let unreadableLogged: string | undefined;
  /** Custody's account (credential-free), or null while it is unreadable. */
  const readSession = async (): Promise<Session | null> => {
    if (!account || cloudBaseUrl === null) return LOCAL;
    const read = await readCloudAccountAccess(account.authority).catch(
      () => null,
    );
    // CAN-10418: a closed reason, logged once per change, never the record.
    // `busy` only means another read held the queue, so it changes nothing.
    const unreadable =
      read === null ? 'failed' : read.kind === 'unavailable' ? read.reason : '';
    if (unreadable !== 'busy') {
      if (unreadable && unreadable !== unreadableLogged)
        void process.stderr.write(
          `[labs-experiments] account custody is unreadable (${unreadable}); Labs stays unresolved and retries\n`,
        );
      unreadableLogged = unreadable || undefined;
    }
    if (read?.kind !== 'ok') return read?.kind === 'inactive' ? LOCAL : null;
    if (!read.hasCredential) return LOCAL;
    // Guests stay local (no sync) but are still targeted as their account.
    if (read.guest)
      return read.accountId
        ? { ...LOCAL, targetingAccountId: read.accountId }
        : LOCAL;
    const id = read.accountId ?? undefined;
    const scope = JSON.stringify([cloudBaseUrl, id ?? 'unresolved']);
    const credential = `${read.credentialGeneration} ${read.sessionExpired}`;
    return {
      scope,
      signedIn: true,
      ready: !!id,
      credential,
      ...(id && { accountId: id, targetingAccountId: id }),
    };
  };
  let [reading, pass, retryMs] = [Promise.resolve(), 0, 0];
  const key = (s: Session): string => `${s.scope} ${s.signedIn} ${s.ready}`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Unreadable custody or unsynced choices: another pass, bounded backoff. */
  const retry = (done: boolean): void => {
    clearTimeout(timer);
    retryMs = done ? 0 : Math.min(retryMs * 2 || 5_000, 300_000);
    timer =
      done || stopped
        ? undefined
        : setTimeout(() => void accountChanged(), retryMs);
    timer?.unref?.();
  };
  /** Applies custody's account at once; syncing never holds the next change. */
  const accountChanged = (): Promise<void> => {
    // The newest notice wins: an older read in flight applies nothing.
    const mine = ++pass;
    const current = (): boolean => started && !stopped && mine === pass;
    return (reading = reading.then(async () => {
      const next = current() ? await readSession() : undefined;
      if (!current() || next === undefined) return;
      if (!next) return retry(false);
      const previous = session;
      session = next;
      // Same scope, another targeted account (a guest change): re-resolve.
      if (
        key(next) === key(previous) &&
        next.targetingAccountId !== previous.targetingAccountId
      )
        service.availabilityChanged();
      const sync =
        key(next) !== key(previous)
          ? service.activate(next)
          : // Same account, new credential or expiry: read its choices again.
            next.credential === previous.credential
            ? service.retryPendingSync()
            : service.refreshChoices();
      void sync.then(() => {
        if (mine === pass) retry(!service.hasPendingSync());
      });
    }));
  };
  const stops = [
    evaluator.onDesktopStateChanged(() => service.availabilityChanged()),
    account?.requests.onAccountChanged(() => void accountChanged()),
    // A save whose background sync fails offline is retried, unprompted.
    service.onSnapshotChanged(() => {
      if (!timer && service.hasPendingSync()) retry(false);
    }),
  ];
  const daemonEpoch = randomUUID();
  const module = defineRuntimeModule({
    name: 'core.featureFlag.labs',
    plane: 'core',
    definitions: {
      queries: QUERIES,
      instructions: INSTRUCTIONS,
      streams: STREAMS,
    },
    handlers: {
      queries: {
        'core.featureFlag.labs.snapshot.get': () => service.getSnapshot(),
      },
      instructions: {
        'core.featureFlag.labs.choice.set': (params) =>
          service.setChoice(params).catch((error: unknown) => {
            if (!(error instanceof LabsExperimentError)) throw error;
            throw new CanopyOperationError({
              kind: REFUSAL_KINDS[error.code],
              code: FEATURE_FLAG_ERROR_CODES.LABS_CHOICE_REFUSED,
              message: error.message,
              details: { reason: error.code },
              retry: { kind: 'never' },
            });
          }),
      },
      streams: {
        'core.featureFlag.labs.events': (_params, _context, sink) => {
          let stop = (): void => undefined;
          const emit = (snapshot: Snapshot): void => {
            const cursor = { daemonEpoch, sequence: snapshot.revision };
            if (sink.emitAt(cursor, { snapshot }) === null) stop();
          };
          stop = service.onSnapshotChanged(emit);
          emit(service.getSnapshot());
          return Promise.resolve(stop);
        },
      },
    },
    services: [
      {
        name: 'core.featureFlag.labs.store',
        plane: 'core',
        stop: {
          3: async (): Promise<void> => {
            for (const stop of stops) stop?.();
            await settle();
          },
        },
      },
    ],
  });
  // daemon.ts keeps the endpoint until this settles, past the phase deadline.
  const settle = async (): Promise<void> => {
    stopped = true;
    own(false);
    retry(true);
    await Promise.allSettled(admitted);
  };
  const start = (): void => {
    if (started || stopped) return;
    started = true;
    own(true);
    void accountChanged();
  };
  return { module, service, start, settle };
}
