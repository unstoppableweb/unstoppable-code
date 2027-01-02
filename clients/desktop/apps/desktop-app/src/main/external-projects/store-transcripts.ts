import { MAX_IMPORT_TRANSCRIPT_BYTES } from './chat-projection';
import {
  isOpenCodeSessionDetails,
  type OpenCodeMessageRow,
  type OpenCodeSessionDetails,
} from '@canopy/core-runtime/node/external-projects/opencode-store';
import type { StoreReadRequest } from '@canopy/core-runtime/node/external-projects/store-read-contract';
import type { StoreReadRunner } from './store-read-runner';
import {
  isT3ThreadDetails,
  type T3ThreadDetails,
  type T3ThreadTranscript,
} from '@canopy/core-runtime/node/external-projects/t3code-store';
import type { DiscoveredSession } from './types';

export class StoreTranscripts {
  private admitted: DiscoveredSession[];
  private readonly textApproved = new Set<string>();
  private readonly t3Reads = new Map<
    string,
    Array<StoreRead<T3ThreadDetails>>
  >();
  private readonly openCodeReads = new Map<
    string,
    Array<StoreRead<OpenCodeSessionDetails>>
  >();
  private readonly requested = new Map<string, Set<string>>();

  constructor(
    private readonly runner: StoreReadRunner,
    admitted: readonly DiscoveredSession[],
  ) {
    this.admitted = [...admitted];
  }

  admit(sessions: readonly DiscoveredSession[]): void {
    this.admitted = [...sessions];
    this.textApproved.clear();
    this.t3Reads.clear();
    this.openCodeReads.clear();
  }

  release(sessions: readonly DiscoveredSession[]): void {
    for (const session of sessions) {
      if (session.kind === 't3-thread')
        this.requested
          .get(`t3\0${session.sourcePath}`)
          ?.delete(session.storeId ?? session.id);
      if (session.kind === 'opencode-session')
        this.requested
          .get(`opencode\0${session.sourcePath}`)
          ?.delete(session.storeId ?? session.id);
      if (session.backing?.kind === 'opencode-session')
        this.requested
          .get(`opencode\0${session.backing.sourcePath}`)
          ?.delete(session.backing.id);
    }
  }

  approveText(sessions: readonly DiscoveredSession[]): void {
    for (const session of sessions) {
      if (session.kind === 't3-thread')
        this.textApproved.add(session.storeId ?? session.id);
    }
  }

  async t3Thread(session: DiscoveredSession): Promise<T3ThreadTranscript> {
    const dbPath = session.sourcePath;
    const threadId = session.storeId ?? session.id;
    const planned = this.admitted
      .filter(
        (entry) =>
          entry.kind === 't3-thread' &&
          entry.sourcePath === dbPath &&
          this.textApproved.has(entry.storeId ?? entry.id),
      )
      .map((entry) => entry.storeId ?? entry.id);
    const details = await this.read(
      this.t3Reads,
      `t3\0${dbPath}`,
      threadId,
      planned,
      (threadIds) => ({ store: 't3code', dbPath, mode: 'threads', threadIds }),
      isT3ThreadDetails,
      'T3 Code',
    );
    return details[threadId] ?? { messages: [], items: [], attachments: [] };
  }

  async openCodeSession(
    dbPath: string,
    sessionId: string,
  ): Promise<OpenCodeMessageRow[]> {
    const planned: string[] = [];
    for (const entry of this.admitted) {
      if (entry.kind === 'opencode-session' && entry.sourcePath === dbPath)
        planned.push(entry.storeId ?? entry.id);
      if (
        entry.backing?.kind === 'opencode-session' &&
        entry.backing.sourcePath === dbPath &&
        entry.backing.sizeBytes <= MAX_IMPORT_TRANSCRIPT_BYTES
      )
        planned.push(entry.backing.id);
    }
    const details = await this.read(
      this.openCodeReads,
      `opencode\0${dbPath}`,
      sessionId,
      planned,
      (sessionIds) => ({
        store: 'opencode',
        dbPath,
        mode: 'sessions',
        sessionIds,
      }),
      isOpenCodeSessionDetails,
      'OpenCode',
    );
    return details[sessionId] ?? [];
  }

  private read<T>(
    cache: Map<string, Array<StoreRead<T>>>,
    key: string,
    id: string,
    planned: readonly string[],
    request: (ids: string[]) => StoreReadRequest,
    guard: (value: unknown) => value is T,
    label: string,
  ): Promise<T> {
    const reads = cache.get(key) ?? [];
    const answered = reads.find((entry) => entry.ids.has(id));
    if (answered) return answered.data;
    const requested = this.requested.get(key) ?? new Set<string>();
    const unread = Array.from(
      new Set(planned.filter((entry) => !requested.has(entry))),
    );
    const ids = unread.includes(id) ? unread : [id];
    for (const entry of ids) requested.add(entry);
    this.requested.set(key, requested);
    const data = this.runner.read(request(ids)).then((response) => {
      if (!response.ok) throw new Error(response.message);
      if (!guard(response.data)) {
        throw new Error(
          `The ${label} store returned data in an unexpected shape`,
        );
      }
      return response.data;
    });
    reads.push({ ids: new Set(ids), data });
    cache.set(key, reads);
    return data;
  }
}

interface StoreRead<T> {
  ids: ReadonlySet<string>;
  data: Promise<T>;
}
