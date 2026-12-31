import type { CoreWorkspaceExternalProjectImportedSession as Ses } from '@canopy/protocol/canopy-core';

export function findImportedSession(
  sessions: Readonly<Record<string, Ses>>,
  session: { id: string; storeId?: string; aliasIds?: readonly string[] },
): Ses | undefined {
  const ids = [session.storeId, session.id, ...(session.aliasIds ?? [])].filter(
    (id): id is string => id !== undefined,
  );
  for (const id of ids)
    if (Object.prototype.hasOwnProperty.call(sessions, id)) return sessions[id];
  return Object.values(sessions).find((r) =>
    r.aliasIds?.some((a) => ids.includes(a)),
  );
}
