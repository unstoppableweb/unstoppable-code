/** @jest-environment jsdom */
// CAN-8939: when the review read after a comment save is refused because the
// worktree's changes can't be read completely, the comments a person has
// stay in the view as saved.
import '../../../cloud-chats/__tests__/jsdom-globals';
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  CodeReviewFile,
  ReviewCommentThread,
} from '@canopy/desktop-shared/types';
import {
  useReviewComments,
  type UseReviewComments,
} from '../useReviewComments';

jest.mock('@canopy/desktop-instrumentation/client', () => ({
  reportClientAppError: jest.fn(),
}));

const UNAVAILABLE =
  "Couldn't read this worktree's changes completely, so the review can't tell whether it is up to date.";

const thread = (id: string, body: string): ReviewCommentThread => ({
  id,
  status: 'open',
  createdAt: '2026-12-03T12:00:00.000Z',
  anchor: {
    source: 'code',
    quote: 'one',
    filePath: 'a.txt',
    side: 'new',
    lineStart: 1,
    lineEnd: 1,
  },
  anchorState: 'matched',
  comments: [
    {
      id: `${id}-comment`,
      author: 'user',
      body,
      createdAt: '2026-12-03T12:00:00.000Z',
    },
  ],
});

const reviewWith = (threads: ReviewCommentThread[]): CodeReviewFile => ({
  version: 1,
  armed: true,
  commentThreads: threads,
  diagrams: {},
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('review comments when the review read is unavailable', () => {
  let container: HTMLDivElement;
  let root: Root;
  let latest: UseReviewComments | null;
  let releaseSave: (file: CodeReviewFile) => void;
  const get = jest.fn(
    (): Promise<never> => Promise.reject(new Error(UNAVAILABLE)),
  );

  function Probe({ review }: { review: CodeReviewFile }): JSX.Element {
    latest = useReviewComments(
      { projectId: 'project-1', worktreeId: 'worktree-1' },
      review,
    );
    return <output>{latest.threads.length}</output>;
  }

  beforeEach(() => {
    latest = null;
    get.mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        codeReview: {
          get,
          saveComments: (): Promise<CodeReviewFile> =>
            new Promise((resolve) => {
              releaseSave = resolve;
            }),
        },
      },
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  test('keeps the saved threads when the read after a save is refused', async () => {
    const first = thread('thread-1', 'one');
    act(() => root.render(<Probe review={reviewWith([first])} />));
    await flush();

    act(() =>
      latest?.addCodeComment(
        {
          source: 'code',
          quote: 'one',
          filePath: 'a.txt',
          side: 'new',
          lineStart: 1,
          lineEnd: 1,
        },
        'two',
      ),
    );
    // A live update while the save is in flight, so the hook reads the
    // review again once the save settles.
    act(() => root.render(<Probe review={reviewWith([first])} />));
    const saved = [first, thread('thread-2', 'two')];
    await act(async () => {
      releaseSave(reviewWith(saved));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await flush();

    expect(get).toHaveBeenCalledTimes(1);
    expect(latest?.threads.map((each) => each.id)).toEqual([
      'thread-1',
      'thread-2',
    ]);
  });
});
