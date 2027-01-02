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
