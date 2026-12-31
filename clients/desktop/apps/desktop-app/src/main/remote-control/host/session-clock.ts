import type { SessionClockReading } from '../remote-protocol';

/** Wall and monotonic clocks drifting apart by more than this mean a sleep. */
const SLEEP_DRIFT_MS = 2_000;

export interface HostClocks {
  wall: () => number;
  monotonic: () => number;
  /** How many times the system has resumed from sleep. */
  resumes: () => number;
}

let systemResumes = 0;

/** Called on the system's resume event: every session clock starts a new generation. */
export function noteSystemResume(): void {
  systemResumes += 1;
}

const SYSTEM_CLOCKS: HostClocks = {
  wall: () => Date.now(),
  monotonic: () => performance.now(),
  resumes: () => systemResumes,
};

/**
 * One session's clock for delivery expiries (CAN-4182): monotonic
 * milliseconds since the session began, so a wall-clock step changes nothing.
 * A resume from sleep starts a new generation, so an expiry stamped before it
 * is stale. So does a gap between the wall and monotonic clocks since the last
 * check: a wall step, or a sleep where the monotonic clock pauses (macOS).
 */
export class SessionClock {
  private readonly origin: number;
  private wallBase: number;
  private monotonicBase: number;
  private generation = 1;
  private resumes: number;

  constructor(private readonly clocks: HostClocks = SYSTEM_CLOCKS) {
    this.origin = clocks.monotonic();
    this.wallBase = clocks.wall();
    this.monotonicBase = this.origin;
    this.resumes = clocks.resumes();
  }

  read(): SessionClockReading {
    const wall = this.clocks.wall();
    const monotonic = this.clocks.monotonic();
    const resumes = this.clocks.resumes();
    if (
      resumes !== this.resumes ||
      Math.abs(wall - this.wallBase - (monotonic - this.monotonicBase)) >
        SLEEP_DRIFT_MS
    )
      this.generation += 1;
    this.resumes = resumes;
    // Measured from the last read, so a slow slew never adds up to a sleep.
    this.wallBase = wall;
    this.monotonicBase = monotonic;
    return { reading: monotonic - this.origin, generation: this.generation };
  }
}
