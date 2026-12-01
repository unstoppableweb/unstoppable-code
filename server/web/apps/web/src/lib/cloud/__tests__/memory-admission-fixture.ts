interface AdmissionKey {
  cloudChatId: number;
  coreSessionId: string;
  clientRequestId: string;
}
interface AdmissionRecord extends AdmissionKey {
  actorUserId: number;
  coreTurnId: string;
  coreTurnRevision: number;
  coreMessageId: string;
  coreAcceptedStateVersion: bigint | null;
}
type AdmissionOrder =
  | { id: 'desc' }
  | { coreAcceptedStateVersion: { sort: 'desc'; nulls: 'first' } };
export const reservationKey = (key: AdmissionKey) =>
  JSON.stringify([key.cloudChatId, key.coreSessionId, key.clientRequestId]);

// PostgreSQL BIGINT order, DESC NULLS FIRST: exact, never via Number or text.
function versionDescNullsFirst(
  left: AdmissionRecord,
  right: AdmissionRecord,
): number {
  const a = left.coreAcceptedStateVersion;
  const b = right.coreAcceptedStateVersion;
  if (a === null || b === null) return a === b ? 0 : a === null ? -1 : 1;
  return a === b ? 0 : a > b ? -1 : 1;
}

export function memoryAdmissionFixture() {
  // Insertion order models the persisted serial ID of each receipt.
  const reservations = new Map<string, AdmissionRecord>();
  const delegate = {
    async createMany({ data }: { data: AdmissionRecord }) {
      if (
        [...reservations.values()].some(
          (row) =>
            row.cloudChatId === data.cloudChatId &&
            row.coreSessionId === data.coreSessionId &&
            (row.clientRequestId === data.clientRequestId ||
              row.coreTurnId === data.coreTurnId ||
              row.coreMessageId === data.coreMessageId ||
              (row.coreAcceptedStateVersion !== null &&
                row.coreAcceptedStateVersion ===
                  data.coreAcceptedStateVersion)),
        )
      )
        return { count: 0 };
      reservations.set(reservationKey(data), { ...data });
      return { count: 1 };
    },
    async findUnique({
      where,
    }: {
      where: { cloudChatId_coreSessionId_clientRequestId: AdmissionKey };
    }) {
      return (
        reservations.get(
          reservationKey(where.cloudChatId_coreSessionId_clientRequestId),
        ) ?? null
      );
    },
    async findFirst({
      where,
      orderBy,
    }: {
      where: { cloudChatId: number; coreSessionId: string };
      orderBy: AdmissionOrder;
    }) {
      const rows = [...reservations.values()].filter(
        (row) =>
          row.cloudChatId === where.cloudChatId &&
          row.coreSessionId === where.coreSessionId,
      );
      if ('id' in orderBy) return rows.at(-1) ?? null;
      return rows.sort(versionDescNullsFirst)[0] ?? null;
    },
  };
  return { reservations, delegate };
}
