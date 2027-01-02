import {
  DELEGATION_TRANSCRIPT_CHAT_LOG,
  type AgentDelegationSnapshot,
  type AgentDelegationTranscript,
} from '@canopy/protocol/delegation';
import { persistedDelegationSnapshot } from '@canopy/agent-transcript';

export { persistedDelegationSnapshot } from '@canopy/agent-transcript';

const SETTLED_STATUSES: ReadonlySet<AgentDelegationSnapshot['status']> =
  new Set<AgentDelegationSnapshot['status']>([
    'completed',
    'failed',
    'cancelled',
    'deadline_exceeded',
    'interrupted',
  ]);

function runKey(transcript: AgentDelegationTranscript): string {
  return `${transcript.delegationId}:${String(transcript.runGeneration)}`;
}

export interface DelegationCardPersistenceOptions {
  publish: (transcript: AgentDelegationTranscript) => void;
  onError?: (error: unknown) => void;
}

export class DelegationCardPersistence {
  private readonly published = new Map<string, string>();
  private readonly latestSequence = new Map<string, number>();
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly options: DelegationCardPersistenceOptions) {}

  offer(transcript: AgentDelegationTranscript, logged: Promise<void>): void {
    const key = runKey(transcript);
    const latest = this.latestSequence.get(key);
    if (latest !== undefined && transcript.sequence <= latest) return;
    this.latestSequence.set(key, transcript.sequence);
    const projection = JSON.stringify(
      persistedDelegationSnapshot(transcript.snapshot),
    );
    if (this.published.get(key) === projection) return;
    this.published.set(key, projection);
    const card: AgentDelegationTranscript = {
      ...transcript,
      transcriptStore: DELEGATION_TRANSCRIPT_CHAT_LOG,
    };
    const ready = SETTLED_STATUSES.has(transcript.snapshot.status)
      ? logged
      : Promise.resolve();
    this.tail = this.tail
      .then(() => ready)
      .catch((error: unknown) => {
        this.options.onError?.(error);
      })
      .then(() => {
        this.options.publish(card);
      });
  }

  flush(): Promise<void> {
    return this.tail;
  }
}
