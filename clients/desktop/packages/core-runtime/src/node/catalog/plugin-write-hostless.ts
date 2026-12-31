/*
 * CAN-9911 T06 (D2): which operations a daemon session declined as
 * `hostUnattached`. Tracked per operation, not per session: one declined
 * remove must never make a lost add reply fall back and run twice.
 */

export interface HostlessOperationLedger<Session extends object> {
  declined(session: Session, operation: string): void;
  isHostless(session: Session, operation: string): boolean;
}

export function createHostlessOperationLedger<
  Session extends object,
>(): HostlessOperationLedger<Session> {
  const declines = new WeakMap<Session, Set<string>>();
  return {
    declined: (session, operation): void => {
      const operations = declines.get(session) ?? new Set<string>();
      operations.add(operation);
      declines.set(session, operations);
    },
    isHostless: (session, operation): boolean =>
      declines.get(session)?.has(operation) === true,
  };
}
