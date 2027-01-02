import {
  SessionClock as CoreSessionClock,
  type HostClocks,
} from '@canopy/core-runtime/node/remote-control-host/session-clock';

export type { HostClocks };

let systemResumes = 0;

export function noteSystemResume(): void {
  systemResumes += 1;
}

const SYSTEM_CLOCKS: HostClocks = {
  wall: () => Date.now(),
  monotonic: () => performance.now(),
  resumes: () => systemResumes,
};

export class SessionClock extends CoreSessionClock {
  constructor(clocks: HostClocks = SYSTEM_CLOCKS) {
    super(clocks);
  }
}
