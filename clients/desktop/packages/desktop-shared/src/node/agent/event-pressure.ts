export interface EventPressureLimits {
  highWaterBytes: number;
  lowWaterBytes: number;
  measureExactly: boolean;
  preserveHandOffOrder: boolean;
}

const DEFAULT_LIMITS: EventPressureLimits = {
  highWaterBytes: 64 * 1024,
  lowWaterBytes: 32 * 1024,
  measureExactly: false,
  preserveHandOffOrder: false,
};

export const GROUP_COMMIT_EVENT_PRESSURE_LIMITS: EventPressureLimits = {
  highWaterBytes: 256 * 1024,
  lowWaterBytes: 128 * 1024,
  measureExactly: true,
  preserveHandOffOrder: true,
};

const ESTIMATE_NODE_LIMIT = 64;
const ESTIMATE_DEPTH_LIMIT = 4;

interface Charge {
  bytes: number;
  uncertain: boolean;
  alone?: boolean;
}

export interface EventPressureCharge {
  readonly bytes: number;
  readonly uncertain: boolean;
  readonly alone?: boolean;
}

export interface EventPressureObserver {
  onCharge(bytesDelta: number, eventsDelta: number): void;
}

export interface EventPressureAdmission {
  alone?: boolean;
}

interface WaitingAdmission {
  sequence: number;
  charge: Charge;
  queuedAt: number;
  resolve: (release: () => void) => void;
}

interface ActiveAdmission {
  sequence: number;
  admittedAt: number;
  previous?: ActiveAdmission;
  next?: ActiveAdmission;
}

interface DrainWaiter {
  position: number;
  resolve: () => void;
}

function estimateCharge(value: unknown): Charge {
  const seen = new Set<object>();
  let visited = 0;
  let uncertain = false;
  const visit = (current: unknown, depth: number): number => {
    if (++visited > ESTIMATE_NODE_LIMIT || depth > ESTIMATE_DEPTH_LIMIT) {
      uncertain = true;
      return 0;
    }
    if (typeof current === 'string') return current.length * 6 + 2;
    if (current === undefined) return 16;
    if (
      current === null ||
      typeof current === 'number' ||
      typeof current === 'boolean'
    ) {
      return 32;
    }
    if (typeof current !== 'object' || seen.has(current)) {
      uncertain = true;
      return 0;
    }
    seen.add(current);
    try {
      if (
        !Array.isArray(current) &&
        Object.getPrototypeOf(current) !== Object.prototype
      ) {
        uncertain = true;
        return 0;
      }
      let bytes = 64;
      if (Array.isArray(current)) {
        if (current.length > ESTIMATE_NODE_LIMIT - visited) {
          uncertain = true;
          return bytes;
        }
        bytes += current.length * 5;
      }
      for (const key in current) {
        if (!Object.prototype.hasOwnProperty.call(current, key)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(current, key);
        if (!descriptor || !('value' in descriptor)) {
          uncertain = true;
          return 0;
        }
        bytes += key.length * 6 + visit(descriptor.value, depth + 1);
        if (uncertain) return bytes;
      }
      return bytes;
    } catch {
      uncertain = true;
      return 0;
    }
  };
  const bytes = visit(value, 0);
  return { bytes: Math.max(1, bytes), uncertain };
}

function measureCharge(value: unknown, estimate: Charge): Charge {
  try {
    const text = JSON.stringify(value);
    if (typeof text !== 'string') return estimate;
    return {
      bytes: Math.max(1, Buffer.byteLength(text, 'utf8')),
      uncertain: false,
    };
  } catch {
    return estimate;
  }
}

export class EventPressureGate {
  private admissions = 0;
  private chargedBytes = 0;
  private activeCount = 0;
  private activeUncertainCount = 0;
  private exclusive = false;
  private paused = false;
  private handoffs = 0;
  private waitingBytes = 0;
  private readonly waiting: Array<WaitingAdmission | undefined> = [];
  private waitingHead = 0;
  private uncertainWaitingCount = 0;
  private oldestActive?: ActiveAdmission;
  private newestActive?: ActiveAdmission;
  private readonly drainWaiters: Array<DrainWaiter | undefined> = [];
  private drainWaitersHead = 0;

  constructor(
    private readonly limits: () => EventPressureLimits | undefined = ():
      | EventPressureLimits
      | undefined => undefined,
    private readonly observer?: EventPressureObserver,
  ) {}

  private observe(bytesDelta: number, eventsDelta: number): void {
    if (!this.observer) return;
    try {
      this.observer.onCharge(bytesDelta, eventsDelta);
    } catch {}
  }

  private current(): EventPressureLimits {
    return this.limits() ?? DEFAULT_LIMITS;
  }

  chargeFor(
    value: unknown,
    admission: EventPressureAdmission = {},
  ): EventPressureCharge {
    const estimate = estimateCharge(value);
    const measured =
      estimate.uncertain && this.current().measureExactly
        ? measureCharge(value, estimate)
        : estimate;
    return admission.alone === true ? { ...measured, alone: true } : measured;
  }

  admit(
    value: unknown,
    admission: EventPressureAdmission = {},
  ): (() => void) | Promise<() => void> {
    return this.admitCharge(this.chargeFor(value, admission)).grant;
  }

  admitCharge(charge: EventPressureCharge): {
    sequence: number;
    grant: (() => void) | Promise<() => void>;
  } {
    const sequence = ++this.admissions;
    return { sequence, grant: this.admitSequenced({ ...charge }, sequence) };
  }

  rechargeWaiting(sequence: number, charge: EventPressureCharge): boolean {
    for (
      let index = this.waiting.length - 1;
      index >= this.waitingHead;
      index--
    ) {
      const entry = this.waiting[index];
      if (!entry || entry.sequence !== sequence) continue;
      const next: Charge = {
        ...charge,
        ...(entry.charge.alone === true ? { alone: true } : {}),
      };
      if (entry.charge.uncertain) this.uncertainWaitingCount -= 1;
      if (next.uncertain) this.uncertainWaitingCount += 1;
      this.waitingBytes += next.bytes - entry.charge.bytes;
      this.observe(next.bytes - entry.charge.bytes, 0);
      entry.charge = next;
      return true;
    }
    return false;
  }

  private admitSequenced(
    charge: Charge,
    sequence: number,
  ): (() => void) | Promise<() => void> {
    const limits = this.current();
    this.observe(charge.bytes, 1);
    if (this.waiting.length === this.waitingHead && this.canAdmit(charge)) {
      if (!limits.preserveHandOffOrder || this.handoffs === 0)
        return this.grant(charge, sequence);
      return this.handOff(this.grant(charge, sequence));
    }
    this.paused = true;
    return new Promise<() => void>((resolve) => {
      this.waiting.push({ sequence, charge, queuedAt: Date.now(), resolve });
      this.waitingBytes += charge.bytes;
      if (charge.uncertain) this.uncertainWaitingCount += 1;
      this.pump();
    });
  }

  drain(): Promise<void> {
    const position = this.admissions;
    if (position < this.lowestUnreleasedSequence()) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) =>
      this.drainWaiters.push({ position, resolve }),
    );
  }

  snapshot(): {
    chargedBytes: number;
    waitingBytes: number;
    activeCount: number;
    waitingCount: number;
    waitingStorageSlots: number;
    oldestAgeMs: number;
    activeUncertainCount: number;
    uncertainWaitingCount: number;
  } {
    const oldestQueuedAt = this.waiting[this.waitingHead]?.queuedAt;
    const oldestActiveAt = this.oldestActive?.admittedAt;
    const oldestAt =
      oldestQueuedAt === undefined
        ? oldestActiveAt
        : oldestActiveAt === undefined
          ? oldestQueuedAt
          : Math.min(oldestQueuedAt, oldestActiveAt);
    return {
      chargedBytes: this.chargedBytes,
      waitingBytes: this.waitingBytes,
      activeCount: this.activeCount,
      waitingCount: this.waiting.length - this.waitingHead,
      waitingStorageSlots: this.waiting.length,
      oldestAgeMs: oldestAt === undefined ? 0 : Date.now() - oldestAt,
      activeUncertainCount: this.activeUncertainCount,
      uncertainWaitingCount: this.uncertainWaitingCount,
    };
  }

  private noteHandoff(): void {
    this.handoffs += 1;
    queueMicrotask(() => {
      this.handoffs -= 1;
    });
  }

  private handOff(release: () => void): Promise<() => void> {
    this.handoffs += 1;
    queueMicrotask(() =>
      queueMicrotask(() => {
        this.handoffs -= 1;
      }),
    );
    return Promise.resolve(release);
  }

  private canAdmit(charge: Charge): boolean {
    if (this.exclusive || this.paused) return false;
    const { highWaterBytes } = this.current();
    if (
      charge.uncertain ||
      charge.alone === true ||
      charge.bytes > highWaterBytes
    ) {
      return this.activeCount === 0;
    }
    return this.chargedBytes + charge.bytes <= highWaterBytes;
  }

  private grant(charge: Charge, sequence: number): () => void {
    const admission: ActiveAdmission = {
      sequence,
      admittedAt: Date.now(),
      previous: this.newestActive,
    };
    if (this.newestActive) this.newestActive.next = admission;
    else this.oldestActive = admission;
    this.newestActive = admission;
    this.activeCount += 1;
    if (charge.uncertain) this.activeUncertainCount += 1;
    this.chargedBytes += charge.bytes;
    const { highWaterBytes } = this.current();
    const exclusive =
      charge.uncertain ||
      charge.alone === true ||
      charge.bytes > highWaterBytes;
    if (exclusive) this.exclusive = true;
    if (this.chargedBytes >= highWaterBytes || exclusive) this.paused = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeCount -= 1;
      if (charge.uncertain) this.activeUncertainCount -= 1;
      this.chargedBytes -= charge.bytes;
      if (admission.previous) admission.previous.next = admission.next;
      else this.oldestActive = admission.next;
      if (admission.next) admission.next.previous = admission.previous;
      else this.newestActive = admission.previous;
      admission.previous = undefined;
      admission.next = undefined;
      this.observe(-charge.bytes, -1);
      if (exclusive) this.exclusive = false;
      if (this.chargedBytes <= this.current().lowWaterBytes)
        this.paused = false;
      this.pump();
      this.resolveDrains();
    };
  }

  private lowestUnreleasedSequence(): number {
    return (
      this.oldestActive?.sequence ??
      this.waiting[this.waitingHead]?.sequence ??
      Infinity
    );
  }

  private resolveDrains(): void {
    if (this.drainWaitersHead === this.drainWaiters.length) return;

    const lowestUnreleased = this.lowestUnreleasedSequence();
    while (this.drainWaitersHead < this.drainWaiters.length) {
      const waiter = this.drainWaiters[this.drainWaitersHead];
      if (!waiter || waiter.position >= lowestUnreleased) break;
      this.drainWaiters[this.drainWaitersHead] = undefined;
      this.drainWaitersHead += 1;
      waiter.resolve();
    }

    if (this.drainWaitersHead === this.drainWaiters.length) {
      this.drainWaiters.length = 0;
      this.drainWaitersHead = 0;
    } else if (
      this.drainWaitersHead > 1024 &&
      this.drainWaitersHead * 2 >= this.drainWaiters.length
    ) {
      this.drainWaiters.splice(0, this.drainWaitersHead);
      this.drainWaitersHead = 0;
    }
  }

  private pump(): void {
    while (this.waitingHead < this.waiting.length) {
      const next = this.waiting[this.waitingHead];
      if (!next || !this.canAdmit(next.charge)) break;
      this.waiting[this.waitingHead] = undefined;
      this.waitingHead += 1;
      this.waitingBytes -= next.charge.bytes;
      if (next.charge.uncertain) this.uncertainWaitingCount -= 1;
      next.resolve(this.grant(next.charge, next.sequence));
      if (this.current().preserveHandOffOrder) this.noteHandoff();
    }
    if (this.waitingHead === this.waiting.length) {
      this.waiting.length = 0;
      this.waitingHead = 0;
    } else if (
      this.waitingHead > 1024 &&
      this.waitingHead * 2 >= this.waiting.length
    ) {
      this.waiting.splice(0, this.waitingHead);
      this.waitingHead = 0;
    }
  }
}
