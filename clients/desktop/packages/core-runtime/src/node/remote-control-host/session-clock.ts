import type { SessionClockReading } from '@canopy/protocol/remote-control';

const SLEEP_DRIFT_MS = 2_000;

export interface HostClocks {
  wall: () => number;
  monotonic: () => number;
  resumes: () => number;
}

const PROCESS_CLOCKS: HostClocks = {
  wall: () => Date.now(),
  monotonic: () => performance.now(),
  resumes: () => 0,
};

export class SessionClock {
  private readonly origin: number;
  private wallBase: number;
  private monotonicBase: number;
  private generation = 1;
  private resumes: number;

  constructor(private readonly clocks: HostClocks = PROCESS_CLOCKS) {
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
    this.wallBase = wall;
    this.monotonicBase = monotonic;
    return { reading: monotonic - this.origin, generation: this.generation };
  }
}
