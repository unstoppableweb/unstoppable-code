let generation = 0;
let readFence = 0;
let accountUnconfirmed = false;

export function pairedAccountGeneration(): number {
  return generation;
}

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

export function isPairedAccountUnconfirmed(): boolean {
  return accountUnconfirmed;
}

const confirmedListeners = new Set<() => void>();

export function subscribePairedAccountConfirmed(
  listener: () => void,
): () => void {
  confirmedListeners.add(listener);
  return (): void => {
    confirmedListeners.delete(listener);
  };
}

const changeListeners = new Set<() => void>();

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

let oneWindowEpoch = 0;

export function retirePairedActions(): void {
  oneWindowEpoch += 1;
}

export function pairedDeviceReadFence(deviceId: string): number {
  return deviceFences.get(deviceId) ?? 0;
}

export function advancePairedDeviceReadFence(deviceId: string): void {
  deviceFences.set(deviceId, pairedDeviceReadFence(deviceId) + 1);
}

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

const pairedReadsInFlight = new Map<string, Set<Promise<unknown>>>();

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

export function pairedReadsSettled(scopeKey: string): Promise<void> {
  return Promise.allSettled([
    ...(pairedReadsInFlight.get(scopeKey) ?? []),
  ]).then(() => undefined);
}
