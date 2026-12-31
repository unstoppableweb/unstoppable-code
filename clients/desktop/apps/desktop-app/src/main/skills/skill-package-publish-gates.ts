import { randomUUID } from 'node:crypto';

export interface PackagePublishFolder {
  readonly resourceId: string;
  readonly localName: string;
  readonly created: boolean;
}

type Approve = (folders: readonly PackagePublishFolder[]) => Promise<void>;

const GATES = Symbol.for('canopy.skillPackagePublishGates');
const gates: Map<string, Approve> = ((): Map<string, Approve> => {
  const slot = globalThis as { [GATES]?: Map<string, Approve> };
  return (slot[GATES] ??= new Map<string, Approve>());
})();

export class PackagePublishGateClosedError extends Error {
  constructor() {
    super('The package install that asked to publish is no longer waiting.');
    this.name = 'PackagePublishGateClosedError';
  }
}

export function openPackagePublishGate(approve: Approve): {
  readonly gateId: string;
  close(): void;
} {
  const gateId = randomUUID();
  gates.set(gateId, approve);
  return { gateId, close: () => void gates.delete(gateId) };
}

export async function approvePackagePublish(
  gateId: string,
  folders: readonly PackagePublishFolder[],
): Promise<void> {
  const approve = gates.get(gateId);
  if (!approve) throw new PackagePublishGateClosedError();
  gates.delete(gateId);
  await approve(folders);
}

export class PackagePublishRefusedError extends Error {
  constructor(
    readonly reason: 'changed' | 'unavailable' | 'failed',
    readonly failure: unknown,
  ) {
    super(
      failure instanceof Error ? failure.message : 'The package was refused.',
    );
    this.name = 'PackagePublishRefusedError';
  }
}
