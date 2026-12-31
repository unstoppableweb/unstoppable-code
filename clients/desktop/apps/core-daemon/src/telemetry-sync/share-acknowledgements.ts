import type {
  TelemetryIngestResponse,
  TelemetryTurnPayload,
} from '@canopy/protocol';

const MAX_RECORD_AGE_MS = 6 * 60 * 60 * 1000;
const MAX_RECORDED_CHATS = 64;

export interface PreparedShareTurn {
  readonly payload: TelemetryTurnPayload;
  readonly bytes: number;
  readonly digest: string;
}

interface ShareUploadRecord {
  readonly fingerprint: string;
  readonly fullUploadAt: number;
  readonly serverIdentity: string;
  readonly digests: ReadonlyMap<string, string>;
}

interface ActiveChat {
  uploads: number;
  overlapped: boolean;
}

function serverIdentityOf(
  response: TelemetryIngestResponse,
  worktreeLocalId: string,
): string | null {
  const worktree = response.workspace.worktrees.find(
    (candidate) => candidate.clientLocalId === worktreeLocalId,
  );
  return worktree?.externalId && response.workspace.externalId
    ? JSON.stringify([response.workspace.externalId, worktree.externalId])
    : null;
}

export class ShareUpload {
  private readonly digests: Map<string, string>;
  private serverIdentity: string | null;
  private fullUploadAt: number;
  private skipsTurns: boolean;
  private recordable: boolean;

  constructor(
    readonly chatKey: string,
    readonly fingerprint: string | null,
    readonly epoch: number,
    private readonly startedAt: number,
    prior: ShareUploadRecord | null,
  ) {
    this.digests = new Map(prior?.digests);
    this.serverIdentity = prior?.serverIdentity ?? null;
    this.fullUploadAt = prior?.fullUploadAt ?? startedAt;
    this.skipsTurns = prior !== null;
    this.recordable = fingerprint !== null;
  }

  select(turns: readonly PreparedShareTurn[]): readonly PreparedShareTurn[] {
    const ids = new Set(turns.map(({ payload }) => payload.clientTurnId));
    if (ids.size !== turns.length) {
      this.distrust();
      this.restart();
    }
    if (!this.skipsTurns) return turns;
    for (const id of Array.from(this.digests.keys())) {
      if (!ids.has(id)) this.digests.delete(id);
    }
    const newestFirst = [...turns].reverse();
    const policyProbe =
      newestFirst.find(({ payload }) => payload.body !== undefined) ??
      newestFirst[0];
    return turns.filter(
      (turn) =>
        turn === policyProbe ||
        this.digests.get(turn.payload.clientTurnId) !== turn.digest,
    );
  }

  sending(turnIds: readonly string[]): void {
    for (const id of turnIds) this.digests.delete(id);
  }

  received(
    response: TelemetryIngestResponse,
    worktreeLocalId: string,
    sent: ReadonlyMap<string, string>,
  ): 'continue' | 'send-everything' {
    const identity = serverIdentityOf(response, worktreeLocalId);
    if (
      identity === null ||
      (this.serverIdentity !== null && identity !== this.serverIdentity)
    ) {
      if (this.skipsTurns) return 'send-everything';
      this.distrust();
      return 'continue';
    }
    this.serverIdentity = identity;
    for (const worktree of response.workspace.worktrees) {
      if (worktree.clientLocalId !== worktreeLocalId) continue;
      for (const { clientTurnId } of worktree.turns) {
        const digest = sent.get(clientTurnId);
        if (digest !== undefined) this.digests.set(clientTurnId, digest);
      }
    }
    return 'continue';
  }

  restart(): void {
    this.digests.clear();
    this.serverIdentity = null;
    this.fullUploadAt = this.startedAt;
    this.skipsTurns = false;
  }

  distrust(): void {
    this.recordable = false;
  }

  record(): ShareUploadRecord | null {
    return this.recordable &&
      this.fingerprint !== null &&
      this.serverIdentity !== null
      ? {
          fingerprint: this.fingerprint,
          fullUploadAt: this.fullUploadAt,
          serverIdentity: this.serverIdentity,
          digests: this.digests,
        }
      : null;
  }
}

export class ShareAcknowledgements {
  private readonly records = new Map<string, ShareUploadRecord>();
  private readonly active = new Map<string, ActiveChat>();
  private epoch = 0;

  invalidateAll(): void {
    this.epoch += 1;
    this.records.clear();
  }

  open(
    chatKey: string,
    fingerprint: string | null,
    now: number,
    skipUploadedTurns: boolean,
  ): ShareUpload {
    const active = this.active.get(chatKey) ?? {
      uploads: 0,
      overlapped: false,
    };
    active.uploads += 1;
    if (active.uploads > 1) active.overlapped = true;
    this.active.set(chatKey, active);
    const record = this.records.get(chatKey);
    const age = record ? now - record.fullUploadAt : 0;
    const usable =
      skipUploadedTurns &&
      record !== undefined &&
      !active.overlapped &&
      record.fingerprint === fingerprint &&
      age >= 0 &&
      age < MAX_RECORD_AGE_MS;
    return new ShareUpload(
      chatKey,
      fingerprint,
      this.epoch,
      now,
      usable ? record : null,
    );
  }

  close(upload: ShareUpload, fingerprintNow: string | null): void {
    const active = this.active.get(upload.chatKey);
    const overlapped = active?.overlapped !== false;
    if (active) {
      active.uploads -= 1;
      if (active.uploads === 0) this.active.delete(upload.chatKey);
    }
    this.records.delete(upload.chatKey);
    const record = upload.record();
    if (
      record === null ||
      overlapped ||
      upload.epoch !== this.epoch ||
      record.fingerprint !== fingerprintNow
    ) {
      return;
    }
    this.records.set(upload.chatKey, record);
    for (const oldest of this.records.keys()) {
      if (this.records.size <= MAX_RECORDED_CHATS) break;
      this.records.delete(oldest);
    }
  }
}
