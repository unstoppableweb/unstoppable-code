import { setTimeout as sleep } from 'node:timers/promises';
import type {
  CopilotServiceRepair,
  CopilotServiceRepairCheck,
  CopilotServiceRepairFailure,
  CopilotServiceRepairOutcome,
} from '@canopy/desktop-shared/types/copilot-connection';
import type { CopilotSetupHold } from './daemon-copilot-connection-route';

export interface PublishedCopilotService {
  readonly pid: number;
  readonly startIdentity: string;
  readonly lifetime?: 'service';
}

export type CopilotReadiness =
  | 'ready'
  | 'unproven'
  | 'held_elsewhere'
  | 'unavailable';

type NoteFailure = (error: unknown) => void;

export interface CopilotServiceRepairPorts<S extends PublishedCopilotService> {
  allowed(): boolean;
  setupRunning(): boolean;
  holdSetups(): CopilotSetupHold | null;
  readiness(
    repair: CopilotServiceRepair,
    failed: NoteFailure,
  ): Promise<CopilotReadiness>;
  serves(repair: CopilotServiceRepair, signal: AbortSignal): Promise<boolean>;
  needsServiceOfThisApp(): boolean;
  published(signal: AbortSignal): Promise<S | null>;
  owned(signal: AbortSignal): Promise<boolean>;
  otherOwner(service: S): 'none' | 'running' | 'unconfirmed';
  claim(
    service: S,
    signal: AbortSignal,
    failed: NoteFailure,
  ): Promise<'claimed' | 'another_app_owns' | 'claim_unavailable'>;
  claims(): number;
  requestStop(
    service: S,
    signal: AbortSignal,
    failed: NoteFailure,
  ): Promise<'sent' | 'gone' | 'not_sent' | 'another_app_owns'>;
  released(
    service: S,
    signal: AbortSignal,
    failed: NoteFailure,
  ): Promise<boolean>;
  attach(signal: AbortSignal): Promise<void>;
  report(
    repair: CopilotServiceRepair,
    outcome: CopilotServiceRepairOutcome,
    error?: unknown,
  ): void;
  reportCheck(repair: CopilotServiceRepair, error: unknown): void;
}

export interface CopilotServiceRepairs {
  check(repair: CopilotServiceRepair): Promise<CopilotServiceRepairCheck>;
  repair(repair: CopilotServiceRepair): Promise<CopilotServiceRepairOutcome>;
}

const RESTART: CopilotServiceRepair = 'restart-background-service';
const RECONNECT_WAIT_MS = 15_000;
const RECONNECT_POLL_MS = 250;

export function createCopilotServiceRepairs<S extends PublishedCopilotService>(
  ports: CopilotServiceRepairPorts<S>,
  signal: AbortSignal,
): CopilotServiceRepairs {
  let running:
    | {
        readonly repair: CopilotServiceRepair;
        readonly outcome: Promise<CopilotServiceRepairOutcome>;
      }
    | undefined;

  const allowed = (): boolean => !signal.aborted && ports.allowed();

  const isManaged = (
    repair: CopilotServiceRepair,
    service: S | null,
  ): boolean => repair === RESTART && service?.lifetime === 'service';

  const heldByThisApp = async (service: S): Promise<boolean> =>
    ports.otherOwner(service) === 'none' && (await ports.owned(signal));

  const stillPublished = async (service: S): Promise<boolean> => {
    const current = await ports.published(signal);
    return (
      current?.pid === service.pid &&
      current.startIdentity === service.startIdentity
    );
  };

  const attachAndRead = async (
    repair: CopilotServiceRepair,
    failed: NoteFailure,
  ): Promise<CopilotReadiness> => {
    let attachError: unknown;
    const attach = (): Promise<void> =>
      ports.attach(signal).then(
        () => {
          attachError = undefined;
        },
        (error: unknown) => {
          attachError = error;
        },
      );
    let startAgainUntil = performance.now() + RECONNECT_WAIT_MS;
    await attach();
    const until = performance.now() + RECONNECT_WAIT_MS;
    for (;;) {
      signal.throwIfAborted();
      let readError: unknown;
      const readiness = await ports.readiness(repair, (error) => {
        readError = error;
      });
      failed(
        readiness === 'unavailable'
          ? (attachError ?? readError)
          : (readError ?? attachError),
      );
      const now = performance.now();
      if (readiness !== 'unavailable' || now >= until) return readiness;
      if (await ports.published(signal))
        await sleep(RECONNECT_POLL_MS, undefined, { signal });
      else if (now < startAgainUntil) {
        startAgainUntil = 0;
        await attach();
      } else return readiness;
    }
  };

  const stop = async (
    replaced: () => void,
    failed: NoteFailure,
  ): Promise<CopilotServiceRepairFailure | null> => {
    failed(undefined);
    const service = await ports.published(signal);
    if (!service) return null;
    if (service.lifetime === 'service') return 'service_managed';
    if (!(await ports.owned(signal))) return 'another_app_owns';
    if (!allowed()) return 'not_allowed_now';
    let stopError: unknown;
    const request = await ports.requestStop(service, signal, (error) => {
      stopError ??= error;
      failed(stopError);
    });
    if (request === 'another_app_owns') return request;
    if (
      request === 'not_sent' ||
      !(await ports.released(service, signal, (error) =>
        failed(stopError ?? error),
      ))
    )
      return 'did_not_stop';
    replaced();
    return null;
  };

  const attempt = async (
    repair: CopilotServiceRepair,
    replaced: () => void,
    failed: NoteFailure,
  ): Promise<CopilotServiceRepairOutcome> => {
    const found = await ports.published(signal);
    const usable = !found || (await heldByThisApp(found));
    if (usable && (await ports.readiness(repair, () => undefined)) === 'ready')
      return 'done';
    let claims = ports.claims();
    const service = await ports.published(signal);
    if (service) {
      if (isManaged(repair, service)) return 'service_managed';
      if (!(await heldByThisApp(service))) {
        const claim = await ports.claim(service, signal, failed);
        if (claim !== 'claimed' && (await stillPublished(service)))
          return claim;
      }
      if ((await attachAndRead(repair, failed)) === 'ready') return 'done';
      if (repair !== RESTART || !ports.needsServiceOfThisApp()) {
        const current = await ports.published(signal);
        return current && ports.otherOwner(current) === 'running'
          ? 'another_app_owns'
          : 'did_not_start';
      }
      claims = ports.claims();
      const failure = await stop(replaced, failed);
      if (failure) return failure;
    }
    if ((await attachAndRead(repair, failed)) === 'ready') return 'done';
    if (!(await ports.published(signal))) return 'did_not_start';
    const startedHere =
      (await ports.owned(signal)) && ports.claims() === claims;
    return startedHere ? 'did_not_start' : 'lost_race';
  };

  const run = async (
    repair: CopilotServiceRepair,
  ): Promise<CopilotServiceRepairOutcome> => {
    if (!allowed()) return 'not_allowed_now';
    const hold = ports.holdSetups();
    if (!hold) return 'setup_running';
    let end: Parameters<CopilotSetupHold['release']>[0] = 'service_kept';
    let outcome: CopilotServiceRepairOutcome;
    let failure: unknown;
    try {
      outcome = await attempt(
        repair,
        () => {
          end = 'service_replaced';
        },
        (error) => {
          failure = error;
        },
      );
    } catch (error) {
      failure = error;
      outcome = 'did_not_start';
    }
    if (outcome !== 'done' && !allowed()) outcome = 'not_allowed_now';
    await hold.release(end);
    ports.report(repair, outcome, outcome === 'done' ? undefined : failure);
    return outcome;
  };

  return {
    async check(repair) {
      const failed =
        <T>(answer: T) =>
        (error: unknown): T => {
          ports.reportCheck(repair, error);
          return answer;
        };
      const service = await ports.published(signal).catch(failed(null));
      const serves = async (): Promise<boolean> =>
        service !== null &&
        (await heldByThisApp(service)) &&
        (await ports.serves(repair, signal));
      if (await serves().catch(failed(false))) return { kind: 'clear' };
      const refused = (
        outcome: CopilotServiceRepairFailure,
      ): CopilotServiceRepairCheck => ({ kind: 'refused', outcome });
      if (!allowed()) return refused('not_allowed_now');
      if (ports.setupRunning()) return refused('setup_running');
      if (isManaged(repair, service)) return refused('service_managed');
      return service && ports.otherOwner(service) === 'running'
        ? refused('another_app_owns')
        : { kind: 'confirm' };
    },
    async repair(repair) {
      while (running && running.repair !== repair) await running.outcome;
      if (running) return running.outcome;
      const outcome = run(repair).finally(() => {
        running = undefined;
      });
      running = { repair, outcome };
      return outcome;
    },
  };
}
