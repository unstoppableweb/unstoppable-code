import type {
  CloudProjectLifecycleEvent,
  CloudProjectLifecycleEventsPage,
} from '@canopy/protocol/project-identity';

export const EVENT_PAGES_MAX = 10;

export interface FeedFoldPosition<State> {
  state: State;
  cursor: string | null;
}

export interface FeedFold<State> extends FeedFoldPosition<State> {
  complete: boolean;
}

export interface FeedFoldRead<State> {
  page(after: string | null): Promise<CloudProjectLifecycleEventsPage>;
  step(state: State, event: CloudProjectLifecycleEvent): State;
  refused(error: unknown): boolean;
}

export async function foldFeed<State>(
  initial: State,
  from: FeedFoldPosition<State> | null,
  read: FeedFoldRead<State>,
  onPage: (position: FeedFoldPosition<State>) => void = (): void => {},
): Promise<FeedFold<State>> {
  let state = from?.state ?? initial;
  let cursor = from?.cursor ?? null;
  for (let page = 0; page < EVENT_PAGES_MAX; page++) {
    let events: CloudProjectLifecycleEventsPage;
    try {
      events = await read.page(cursor);
    } catch (error) {
      if (cursor === null || !read.refused(error)) throw error;
      state = initial;
      cursor = null;
      continue;
    }
    for (const { event } of events.events) state = read.step(state, event);
    cursor = events.nextCursor;
    onPage({ state, cursor });
    if (!events.hasMore) return { state, cursor, complete: true };
  }
  return { state, cursor, complete: false };
}

export class FeedFolds<State> {
  private readonly folds = new Map<string, FeedFoldPosition<State>>();

  constructor(private readonly initial: State) {}

  fold(key: string, read: FeedFoldRead<State>): Promise<FeedFold<State>> {
    return foldFeed(
      this.initial,
      this.folds.get(key) ?? null,
      read,
      (position) => {
        this.folds.set(key, position);
      },
    );
  }
}
