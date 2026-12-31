import { DatabaseSync } from 'node:sqlite';
import { openRemovalCommandLog, type RemovalCommand } from './removal-commands';

const JOIN_TIMEOUT_MS = 5_000;

const joinedConnections = new Set<DatabaseSync>();

export interface RemovalProcessPermit {
  readonly lockPath: string;
  readonly token: string;
}

export interface RemovalProcessPresence {
  willStartCommand(): RemovalCommand;
  leave(): void;
}

export class RemovalProcessNotAdmittedError extends Error {
  constructor(readonly underlying?: unknown) {
    super(
      'This removal is no longer owned by the service that started it. Nothing was changed.',
    );
    this.name = 'RemovalProcessNotAdmittedError';
  }
}

export function joinRemovalProcesses(
  permit: RemovalProcessPermit,
): RemovalProcessPresence {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(permit.lockPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${JOIN_TIMEOUT_MS}; BEGIN`);
    const token = db.prepare('SELECT token FROM removal').get()?.token;
    if (token !== permit.token) throw new RemovalProcessNotAdmittedError();
  } catch (error) {
    db?.close();
    if (error instanceof RemovalProcessNotAdmittedError) throw error;
    throw new RemovalProcessNotAdmittedError(error);
  }
  const joined = db;
  const commands = openRemovalCommandLog(permit.lockPath);
  joinedConnections.add(joined);
  return {
    willStartCommand: () => commands.willStart(),
    leave() {
      commands.close();
      joined.close();
      joinedConnections.delete(joined);
    },
  };
}
