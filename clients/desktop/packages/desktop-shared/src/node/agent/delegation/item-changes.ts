import type {
  AgentDelegationTranscript,
  AgentDelegationTranscriptItem,
} from '@canopy/protocol/delegation';

export const DELEGATION_SETTLED_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'deadline_exceeded',
  'interrupted',
]);

export function sameDelegationItem(
  left: AgentDelegationTranscriptItem | undefined,
  right: AgentDelegationTranscriptItem,
): boolean {
  if (
    !left ||
    left.type !== right.type ||
    left.id !== right.id ||
    left.sequence !== right.sequence ||
    left.occurredAt !== right.occurredAt
  )
    return false;
  if (right.type === 'tool')
    return (
      left.type === 'tool' &&
      left.toolName === right.toolName &&
      left.input === right.input &&
      left.output === right.output &&
      left.isError === right.isError
    );
  return left.type !== 'tool' && left.text === right.text;
}

export function delegationRunKey(transcript: {
  delegationId: string;
  runGeneration: number;
}): string {
  return `${transcript.delegationId}:${String(transcript.runGeneration)}`;
}

export const DELEGATION_LIVE_KEYFRAME_MS = 5_000;

interface LiveRun {
  readonly sent: Map<string, AgentDelegationTranscriptItem>;
  keyframeAt: number;
}

export interface DelegationLiveFramesOptions {
  now?: () => number;
  keyframeMs?: number;
}

export class DelegationLiveFrames {
  private readonly runs = new Map<string, LiveRun>();
  private readonly now: () => number;
  private readonly keyframeMs: number;

  constructor(options: DelegationLiveFramesOptions = {}) {
    this.now = options.now ?? Date.now;
    this.keyframeMs = options.keyframeMs ?? DELEGATION_LIVE_KEYFRAME_MS;
  }

  keyframe(transcript: AgentDelegationTranscript): AgentDelegationTranscript {
    const key = delegationRunKey(transcript);
    if (DELEGATION_SETTLED_STATUSES.has(transcript.snapshot.status)) {
      this.runs.delete(key);
      return transcript;
    }
    return this.rememberKeyframe(key, transcript, this.now());
  }

  frame(transcript: AgentDelegationTranscript): AgentDelegationTranscript {
    const key = delegationRunKey(transcript);
    const at = this.now();
    if (DELEGATION_SETTLED_STATUSES.has(transcript.snapshot.status)) {
      this.runs.delete(key);
      return transcript;
    }
    const run = this.runs.get(key);
    if (!run || at - run.keyframeAt >= this.keyframeMs)
      return this.rememberKeyframe(key, transcript, at);
    const changed = transcript.transcript.filter((item) => {
      if (sameDelegationItem(run.sent.get(item.id), item)) return false;
      run.sent.set(item.id, item);
      return true;
    });
    return { ...transcript, transcriptMode: 'patch', transcript: changed };
  }

  private rememberKeyframe(
    key: string,
    transcript: AgentDelegationTranscript,
    at: number,
  ): AgentDelegationTranscript {
    this.runs.set(key, {
      sent: new Map(transcript.transcript.map((item) => [item.id, item])),
      keyframeAt: at,
    });
    return transcript;
  }

  clear(): void {
    this.runs.clear();
  }
}
