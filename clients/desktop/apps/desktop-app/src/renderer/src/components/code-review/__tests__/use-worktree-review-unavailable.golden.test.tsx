/** @jest-environment jsdom */
// CAN-8939: when core.review.get refuses a worktree whose changes can't be
// read completely, the review view keeps the refusal's message as its error
// and has no fingerprint, so it compares nothing and shows the error (the
// change diagram panel's "Couldn't load diagrams." notice with these details).
import '../../../cloud-chats/__tests__/jsdom-globals';
import { act, type JSX } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useWorktreeReview } from '../useWorktreeReview';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const UNAVAILABLE =
  "Couldn't read this worktree's changes completely, so the review can't tell whether it is up to date.";

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function Probe(): JSX.Element {
  const entry = useWorktreeReview('project-1', 'worktree-1', true, true);
  return (
    <output data-testid="entry">
      {JSON.stringify({
        error: entry.error ?? null,
        fingerprint: entry.fingerprint ?? null,
      })}
    </output>
  );
}

describe('the review view when core.review.get is unavailable', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        codeReview: {
          get: (): Promise<never> => Promise.reject(new Error(UNAVAILABLE)),
          onUpdated: (): (() => void) => (): void => undefined,
          setModalOpen: (): Promise<void> => Promise.resolve(),
        },
      },
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  test('keeps the refusal as its error and compares no fingerprint', async () => {
    act(() => root.render(<Probe />));
    await flush();

    const shown = container.querySelector('[data-testid="entry"]')?.textContent;
    expect(JSON.parse(shown ?? '{}')).toEqual({
      error: UNAVAILABLE,
      fingerprint: null,
    });
  });
});
