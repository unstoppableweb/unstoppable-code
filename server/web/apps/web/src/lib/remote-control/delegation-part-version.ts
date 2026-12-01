interface DelegationVersion {
  runGeneration: number;
  sequence: number;
}

interface DelegationPart extends Record<string, unknown> {
  data: Record<string, unknown> & { delegation: Record<string, unknown> };
}

/** Live-only card fields: never durable, only overlaid while a run is live. */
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

/** Mirrors `isStreamBackedDelegation`; this module also runs in the server cache. */
function isStreamBackedPart(part: DelegationPart): boolean {
  const store = part.data.delegation.transcriptStore;
  return typeof store === 'string' && store !== 'chat-log-v1';
}

function isLiveStatus(part: DelegationPart): boolean {
  const status = part.data.delegation.status;
  return status === 'pending' || status === 'running';
}

/**
 * Committed durable fields with the given live-only fields, applied only while
 * both the committed card and the live source are pending or running. Any
 * other combination (a terminal committed card, a terminal live frame) leaves
 * the card without live-only fields. The merged `sequence` is the newest live
 * sequence applied, so older live frames are ignored later.
 */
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

/**
 * Stream-backed parts of one generation. A part carrying `streamRevision` is
 * a committed card (card-state events and committed page reads always carry
 * it); a part without one is a live snapshot, or a creation row read before
 * its stream existed. Committed cards keep their creation `sequence`, and the
 * run's live snapshots all have higher sequences, so live sequences are
 * compared only with each other (through the merged `sequence`), never with a
 * stream revision. Durable fields come from the newest committed card; live
 * snapshots only overlay `phase`, `queue` and `approvalPending`. A terminal
 * committed card therefore always wins, and no live frame resurrects it.
 */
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
    // A newer committed card keeps the live fields the retained part shows:
    // live, or already overlaid while both were live.
    return overlayLiveProgress(incoming, existing, sequence, incomingRevision);
  }
  if (incomingVersion.sequence <= existingVersion.sequence) return existing;
  // No committed card yet: the newest unrevisioned part displays whole.
  if (existingRevision === undefined) return incoming;
  return overlayLiveProgress(existing, incoming, sequence, existingRevision);
}

/** Display ordering only; null preserves legacy last-writer behavior. */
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

/**
 * Merge a same-key delegation collision without rolling back display fields.
 * Stream hints join only inside one validated generation, independently of
 * sequence-owned display. They do not order card-only changes (cardRevision).
 * Stream-backed parts of one generation follow {@link mergeStreamBackedParts}.
 */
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
