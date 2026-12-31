interface DelegationVersion {
  runGeneration: number;
  sequence: number;
}

interface DelegationPart extends Record<string, unknown> {
  data: Record<string, unknown> & { delegation: Record<string, unknown> };
}

const LIVE_PROGRESS_FIELDS = ['phase', 'queue', 'approvalPending'] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function isDelegationPart(part: unknown): part is DelegationPart {
  if (!isObject(part)) return false;
  const kind =
    typeof part.kind === 'string'
      ? part.kind
      : typeof part.type === 'string'
        ? part.type
        : null;
  return (
    kind === 'agent' && isObject(part.data) && isObject(part.data.delegation)
  );
}

function delegationVersion(part: unknown): DelegationVersion | null {
  if (!isDelegationPart(part)) return null;
  const { runGeneration, sequence } = part.data.delegation;
  if (
    !isSafeInteger(runGeneration) ||
    runGeneration <= 0 ||
    !isSafeInteger(sequence) ||
    sequence < 0
  )
    return null;
  return { runGeneration, sequence };
}

function streamRevision(part: unknown): number | undefined {
  if (!isDelegationPart(part)) return undefined;
  const revision = part.data.delegation.streamRevision;
  return isSafeInteger(revision) && revision >= 0 ? revision : undefined;
}

function withStreamRevision(
  part: unknown,
  revision: number | undefined,
): unknown {
  if (!isDelegationPart(part)) return part;
  if (
    part.data.delegation.streamRevision === revision &&
    (revision !== undefined || !('streamRevision' in part.data.delegation))
  )
    return part;
  const delegation = { ...part.data.delegation };
  delete delegation.streamRevision;
  if (revision !== undefined) delegation.streamRevision = revision;
  return { ...part, data: { ...part.data, delegation } };
}

function isStreamBackedPart(part: DelegationPart): boolean {
  const store = part.data.delegation.transcriptStore;
  return typeof store === 'string' && store !== 'chat-log-v1';
}

function isLiveStatus(part: DelegationPart): boolean {
  const status = part.data.delegation.status;
  return status === 'pending' || status === 'running';
}

function overlayLiveProgress(
  committed: DelegationPart,
  live: DelegationPart,
  sequence: number,
  revision: number | undefined,
): unknown {
  const delegation: Record<string, unknown> = {
    ...committed.data.delegation,
    sequence,
  };
  for (const field of LIVE_PROGRESS_FIELDS) delete delegation[field];
  if (isLiveStatus(committed) && isLiveStatus(live))
    for (const field of LIVE_PROGRESS_FIELDS) {
      const value = live.data.delegation[field];
      if (value !== undefined) delegation[field] = value;
    }
  return withStreamRevision(
    { ...committed, data: { ...committed.data, delegation } },
    revision,
  );
}

function mergeStreamBackedParts(
  existing: DelegationPart,
  incoming: DelegationPart,
  existingVersion: DelegationVersion,
  incomingVersion: DelegationVersion,
): unknown {
  const existingRevision = streamRevision(existing);
  const incomingRevision = streamRevision(incoming);
  const sequence = Math.max(existingVersion.sequence, incomingVersion.sequence);
  if (incomingRevision !== undefined) {
    if (existingRevision !== undefined && incomingRevision <= existingRevision)
      return existing;
    return overlayLiveProgress(incoming, existing, sequence, incomingRevision);
  }
  if (incomingVersion.sequence <= existingVersion.sequence) return existing;
  if (existingRevision === undefined) return incoming;
  return overlayLiveProgress(existing, incoming, sequence, existingRevision);
}

export function isIncomingDelegationPartNewer(
  existingPart: unknown,
  incomingPart: unknown,
): boolean | null {
  const existing = delegationVersion(existingPart);
  const incoming = delegationVersion(incomingPart);
  if (!existing) return incoming ? true : null;
  if (!incoming) return false;
  if (incoming.runGeneration !== existing.runGeneration)
    return incoming.runGeneration > existing.runGeneration;
  if (incoming.sequence !== existing.sequence)
    return incoming.sequence > existing.sequence;
  const existingRevision = streamRevision(existingPart);
  const incomingRevision = streamRevision(incomingPart);
  return (
    incomingRevision !== undefined &&
    (existingRevision === undefined || incomingRevision > existingRevision)
  );
}

export function mergeDelegationParts(
  existingPart: unknown,
  incomingPart: unknown,
): unknown {
  const existing = delegationVersion(existingPart);
  const incoming = delegationVersion(incomingPart);
  if (
    existing &&
    incoming &&
    existing.runGeneration === incoming.runGeneration &&
    isDelegationPart(existingPart) &&
    isDelegationPart(incomingPart) &&
    isStreamBackedPart(existingPart) &&
    isStreamBackedPart(incomingPart)
  )
    return mergeStreamBackedParts(
      existingPart,
      incomingPart,
      existing,
      incoming,
    );
  const retained =
    isIncomingDelegationPartNewer(existingPart, incomingPart) === false
      ? existingPart
      : incomingPart;
  let revision = streamRevision(retained);
  if (
    existing &&
    incoming &&
    existing.runGeneration === incoming.runGeneration
  ) {
    const existingRevision = streamRevision(existingPart);
    const incomingRevision = streamRevision(incomingPart);
    revision =
      existingRevision === undefined
        ? incomingRevision
        : incomingRevision === undefined
          ? existingRevision
          : Math.max(existingRevision, incomingRevision);
  }
  return withStreamRevision(retained, revision);
}
