import { randomUUID } from 'node:crypto';

/*
 * CAN-9911: a package install's publish gate. Main sends its id with the
 * materialize request; core-daemon, holding its write turn with every skill
 * folder reserved (still empty) and before it copies a file, calls back
 * `approvePackagePublish` with it. The gate records each folder's receipt
 * and rechecks the share, so a dependency is never listed without its
 * provenance and a revoked share never publishes. Each gate answers once.
 */
export interface PackagePublishFolder {
  readonly resourceId: string;
  readonly localName: string;
  readonly created: boolean;
}

type Approve = (folders: readonly PackagePublishFolder[]) => Promise<void>;

// One registry per process, even if this module is instantiated twice.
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

/** Opens a single-use gate for one materialize request. */
export function openPackagePublishGate(approve: Approve): {
  readonly gateId: string;
  close(): void;
} {
  const gateId = randomUUID();
  gates.set(gateId, approve);
  return { gateId, close: () => void gates.delete(gateId) };
}

/** Runs the gate once; an unknown, closed or used gate refuses. */
export async function approvePackagePublish(
  gateId: string,
  folders: readonly PackagePublishFolder[],
): Promise<void> {
  const approve = gates.get(gateId);
  if (!approve) throw new PackagePublishGateClosedError();
  gates.delete(gateId);
  await approve(folders);
}

/**
 * How a gate refused, kept distinct on the wire (CAN-9911): a share that
 * changed or was revoked is `changed`; a hosted read that could not answer
 * is `unavailable`; anything else is `failed`. The install keeps the error
 * (`failure`) and rethrows it, so its typed refusal reaches the caller unchanged.
 */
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
