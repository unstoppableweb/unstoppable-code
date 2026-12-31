import { errorCode, type SupervisionOperations } from './shared';

export function signalProcessGroup(
  pgid: number,
  signal: 'SIGTERM' | 'SIGKILL' | 0,
  ops: SupervisionOperations,
): 'sent' | 'absent' {
  try {
    ops.kill(-pgid, signal);
    return 'sent';
  } catch (error) {
    if (errorCode(error) === 'ESRCH') return 'absent';
    throw error;
  }
}
