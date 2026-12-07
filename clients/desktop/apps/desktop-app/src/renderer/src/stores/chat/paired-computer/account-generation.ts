/**
 * Two counters for this window's paired-computer chats (CAN-8042), and
 * whether the signed-in account is confirmed. No imports: the chat store's
 * hydration and the navigation history read them.
 *
 * - The identity generation stamps history entries and notifications. It
 *   advances only when another account signs in or this one signs out.
 * - The read fence advances on every account notice that may change who is
 *   signed in. A paired chat read that started under an earlier fence never
 *   installs.
 */
let generation = 0;
let readFence = 0;
let accountUnconfirmed = false;

export function pairedAccountGeneration(): number {
  return generation;
}

/** A confirmed switch or sign-out: fences reads too. */
export function advancePairedAccountGeneration(): void {
  generation += 1;
  readFence += 1;
}

export function pairedReadFence(): number {
  return readFence;
}

export function advancePairedReadFence(): void {
  readFence += 1;
}

/**
 * While true, nothing paired opens or installs: the signed-in account is
 * being read, or a read proved nothing.
 */
export function isPairedAccountUnconfirmed(): boolean {
  return accountUnconfirmed;
}

const confirmedListeners = new Set<() => void>();

/** Runs `listener` each time the account goes from unconfirmed to confirmed. */
export function subscribePairedAccountConfirmed(
  listener: () => void,
): () => void {
  confirmedListeners.add(listener);
  return (): void => {
    confirmedListeners.delete(listener);
  };
}

const changeListeners = new Set<() => void>();

/** Runs `listener` each time the account goes unconfirmed, or confirmed. */
export function subscribePairedAccountUnconfirmedChange(
  listener: () => void,
): () => void {
  changeListeners.add(listener);
  return (): void => {
    changeListeners.delete(listener);
  };
}

export function setPairedAccountUnconfirmed(unconfirmed: boolean): void {
  const wasUnconfirmed = accountUnconfirmed;
  accountUnconfirmed = unconfirmed;
  if (wasUnconfirmed !== unconfirmed)
    for (const listener of Array.from(changeListeners)) listener();
  if (wasUnconfirmed && !unconfirmed) {
    for (const listener of Array.from(confirmedListeners)) listener();
    wakeSettledWaiters();
  }
}

const settledWaiters = new Set<() => void>();

function wakeSettledWaiters(): void {
  for (const wake of Array.from(settledWaiters)) wake();
}

/**
 * Waits, while the signed-in account is unconfirmed, until a read confirms
 * it (CAN-8042): the same account, or another one or a sign-out, which also
 * advance the identity generation. Only the timer ends it otherwise: a failed
 * account read leaves the account unconfirmed until a later notice, so the
 * wait is bounded and resolves `false` after `timeoutMs`. The caller then
 * checks its own fence, so an unpair or a switch meanwhile drops its action.
 */
export function waitForPairedAccountSettled(
  timeoutMs: number,
): Promise<boolean> {
  if (!accountUnconfirmed) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (): void => {
      settledWaiters.delete(onConfirmed);
      clearTimeout(timer);
      resolve(!accountUnconfirmed);
    };
    const onConfirmed = (): void => {
      if (!accountUnconfirmed) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    settledWaiters.add(onConfirmed);
  });
}

const deviceFences = new Map<string, number>();

/** Advances when One Window is turned off: nothing pressed before it goes. */
let oneWindowEpoch = 0;

export function retirePairedActions(): void {
  oneWindowEpoch += 1;
}

/** One paired computer's read fence: it advances when it is unpaired. */
export function pairedDeviceReadFence(deviceId: string): number {
  return deviceFences.get(deviceId) ?? 0;
}

export function advancePairedDeviceReadFence(deviceId: string): void {
  deviceFences.set(deviceId, pairedDeviceReadFence(deviceId) + 1);
}

/**
 * What a person's action on a paired computer's chat was taken under
 * (CAN-8042): the identity generation and that computer's fence, recorded
 * when they pressed Send or Stop. Every dispatch to a paired computer
 * requires one and refuses it once either has moved: another account
 * signed in, this one signed out, the computer was unpaired, or One Window
 * was turned off, which closes every paired chat. Only
 * `mintPairedFenceToken` makes one, so a dispatch can't carry a fence read
 * later than the action.
 */
export class PairedFenceToken {
  private constructor(
    readonly deviceId: string,
    private readonly generationAtIntent: number,
    private readonly deviceFenceAtIntent: number,
    private readonly oneWindowEpochAtIntent: number,
  ) {}

  static mint(deviceId: string): PairedFenceToken {
    return new PairedFenceToken(
      deviceId,
      generation,
      pairedDeviceReadFence(deviceId),
      oneWindowEpoch,
    );
  }

  isCurrent(): boolean {
    return (
      this.generationAtIntent === generation &&
      this.deviceFenceAtIntent === pairedDeviceReadFence(this.deviceId) &&
      this.oneWindowEpochAtIntent === oneWindowEpoch
    );
  }
}

export function mintPairedFenceToken(deviceId: string): PairedFenceToken {
  return PairedFenceToken.mint(deviceId);
}

/** Paired chats' whole loads in flight, by chat scope key. */
const pairedReadsInFlight = new Map<string, Set<Promise<unknown>>>();

/** Records a paired chat's whole load, from its start, until it settles. */
export function trackPairedRead(
  scopeKey: string,
  read: Promise<unknown>,
): void {
  const reads = pairedReadsInFlight.get(scopeKey) ?? new Set();
  reads.add(read);
  pairedReadsInFlight.set(scopeKey, reads);
  const forget = (): void => {
    reads.delete(read);
    if (reads.size === 0 && pairedReadsInFlight.get(scopeKey) === reads)
      pairedReadsInFlight.delete(scopeKey);
  };
  read.then(forget, forget);
}

/** Settles once every load of this paired chat now in flight has. */
export function pairedReadsSettled(scopeKey: string): Promise<void> {
  return Promise.allSettled([
    ...(pairedReadsInFlight.get(scopeKey) ?? []),
  ]).then(() => undefined);
}
