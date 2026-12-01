/** @jest-environment jsdom */
/**
 * One composer notice at a time (CAN-8171): a chat's composer shows only its
 * highest-ranked notice from `COMPOSER_NOTICE_ORDER`, on desktop and web. The
 * rest wait their turn, an outranked failure is cleared instead of showing
 * late, a hidden composer gives up the slot, and a notice inside a dialog
 * always shows.
 */
import { act, StrictMode, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ComposerNoticeStack, Notice } from '../../primitives/Notice';
import {
  ComposerNoticeClaimed,
  ComposerNoticeOverlayBoundary,
  ComposerNoticeScope,
  ComposerNoticeSuspend,
} from '../../primitives/composer-notice-slot';
import { composerNoticeOrderProblems } from '../../primitives/composer-notice-order';
import {
  ComposerTipArbiterProvider,
  useComposerTipClaim,
} from '../composer-tip-arbiter';

(
  globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  // The slot logs drops and development warnings; they are not under test.
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  jest.restoreAllMocks();
});

function render(node: ReactNode): void {
  act(() => root.render(node));
}

/** The test ids of the notices on screen, in document order. */
function shown(): string[] {
  return [...host.querySelectorAll('[data-notice-intent]')].map(
    (node) => node.getAttribute('data-testid') ?? '',
  );
}

describe('one composer notice at a time (CAN-8171)', () => {
  it('has a sound order table: every kind once, each with a tier', () => {
    expect(composerNoticeOrderProblems()).toEqual([]);
  });

  it('shows only the highest notice, and closing it reveals the next', () => {
    const closeBlocker = jest.fn<undefined, []>();
    function Composer(): ReactNode {
      const [usage, setUsage] = useState(true);
      return (
        <ComposerNoticeScope scopeKey="chat-a">
          <ComposerNoticeStack>
            <Notice
              composerRank="no-billing-source"
              data-testid="no-billing-source"
              onDismiss={closeBlocker}
            >
              provider
            </Notice>
            {usage ? (
              <Notice
                composerRank="usage-limit"
                data-testid="usage-limit"
                onDismiss={() => setUsage(false)}
              >
                usage
              </Notice>
            ) : null}
            <Notice composerRank="plan-mode-hint" data-testid="tip">
              tip
            </Notice>
          </ComposerNoticeStack>
        </ComposerNoticeScope>
      );
    }
    render(<Composer />);
    expect(shown()).toEqual(['usage-limit']);

    const close = host.querySelector<HTMLButtonElement>(
      '[data-testid="usage-limit"] button',
    );
    expect(close).not.toBeNull();
    act(() => close?.click());
    expect(shown()).toEqual(['no-billing-source']);
    // A waiting blocking notice is never cleared on the user's behalf.
    expect(closeBlocker).not.toHaveBeenCalled();
  });

  it('clears an outranked failure once, and again each time it is outranked after showing', () => {
    const clear = jest.fn<undefined, []>();
    function Composer({ blocked }: { blocked: boolean }): ReactNode {
      return (
        <StrictMode>
          <ComposerNoticeScope scopeKey="chat-a">
            <ComposerNoticeStack>
              {blocked ? (
                <Notice composerRank="usage-limit" data-testid="usage-limit">
                  usage
                </Notice>
              ) : null}
              <Notice
                composerRank="send-refused"
                data-testid="send-refused"
                onDismiss={clear}
              >
                refused
              </Notice>
            </ComposerNoticeStack>
          </ComposerNoticeScope>
        </StrictMode>
      );
    }
    render(<Composer blocked />);
    render(<Composer blocked />);
    expect(shown()).toEqual(['usage-limit']);
    expect(clear).toHaveBeenCalledTimes(1);

    render(<Composer blocked={false} />);
    expect(shown()).toEqual(['send-refused']);
    render(<Composer blocked />);
    expect(clear).toHaveBeenCalledTimes(2);
  });

  it('keeps an unsaved-draft failure waiting under a blocker instead of clearing it', () => {
    const clear = jest.fn<undefined, []>();
    render(
      <ComposerNoticeScope scopeKey="chat-a">
        <ComposerNoticeStack>
          <Notice composerRank="usage-limit" data-testid="usage-limit">
            usage
          </Notice>
          <Notice
            composerRank="draft-save-failed"
            data-testid="draft-save-failed"
            onDismiss={clear}
          >
            draft
          </Notice>
        </ComposerNoticeStack>
      </ComposerNoticeScope>,
    );
    expect(shown()).toEqual(['usage-limit']);
    expect(clear).not.toHaveBeenCalled();
  });

  it('shares one slot between stacks of the same chat and never across chats', () => {
    render(
      <ComposerNoticeScope scopeKey="chat-a">
        <ComposerNoticeStack>
          <Notice composerRank="usage-limit" data-testid="a-usage">
            usage
          </Notice>
        </ComposerNoticeStack>
        <ComposerNoticeScope scopeKey="chat-a">
          <ComposerNoticeStack>
            <Notice composerRank="plan-mode-hint" data-testid="a-tip">
              tip
            </Notice>
          </ComposerNoticeStack>
        </ComposerNoticeScope>
        <ComposerNoticeScope scopeKey="chat-b">
          <ComposerNoticeStack>
            <Notice composerRank="plan-mode-hint" data-testid="b-tip">
              tip
            </Notice>
          </ComposerNoticeStack>
        </ComposerNoticeScope>
      </ComposerNoticeScope>,
    );
    expect(shown()).toEqual(['a-usage', 'b-tip']);
  });

  it('gives a hidden composer’s slot to the queued-message editor shown in its place', () => {
    const clear = jest.fn<undefined, []>();
    render(
      <ComposerNoticeScope scopeKey="chat-a">
        <ComposerNoticeSuspend suspended>
          <ComposerNoticeScope scopeKey="chat-a">
            <ComposerNoticeStack>
              <Notice composerRank="usage-limit" data-testid="hidden-usage">
                usage
              </Notice>
              <Notice
                composerRank="send-refused"
                data-testid="hidden-refused"
                onDismiss={clear}
              >
                refused
              </Notice>
            </ComposerNoticeStack>
          </ComposerNoticeScope>
        </ComposerNoticeSuspend>
        <ComposerNoticeStack>
          <Notice composerRank="no-billing-source" data-testid="editor-notice">
            provider
          </Notice>
        </ComposerNoticeStack>
      </ComposerNoticeScope>,
    );
    expect(shown()).toEqual(['editor-notice']);
    expect(clear).not.toHaveBeenCalled();
  });

  it('always shows a notice inside a dialog, even under a suspended composer', () => {
    render(
      <ComposerNoticeScope scopeKey="chat-a">
        <ComposerNoticeStack>
          <Notice composerRank="usage-limit" data-testid="usage-limit">
            usage
          </Notice>
          <ComposerNoticeOverlayBoundary>
            <Notice data-testid="dialog-notice">dialog</Notice>
          </ComposerNoticeOverlayBoundary>
        </ComposerNoticeStack>
        <ComposerNoticeSuspend suspended>
          <ComposerNoticeOverlayBoundary>
            <ComposerNoticeScope scopeKey="dialog">
              <ComposerNoticeStack>
                <Notice composerRank="usage-limit" data-testid="sheet-usage">
                  usage
                </Notice>
                <Notice
                  composerRank="no-billing-source"
                  data-testid="sheet-provider"
                >
                  provider
                </Notice>
              </ComposerNoticeStack>
            </ComposerNoticeScope>
          </ComposerNoticeOverlayBoundary>
        </ComposerNoticeSuspend>
      </ComposerNoticeScope>,
    );
    expect(shown()).toEqual(['usage-limit', 'dialog-notice', 'sheet-usage']);
  });

  it('holds a composer tip back, unseen, until no other notice is up', () => {
    const impressions: string[] = [];
    function Tip(): ReactNode {
      const { visible } = useComposerTipClaim('plan-mode', true);
      if (visible) impressions.push('plan-mode');
      return visible ? (
        <ComposerNoticeClaimed>
          <Notice data-testid="tip">tip</Notice>
        </ComposerNoticeClaimed>
      ) : null;
    }
    const composer = (blocked: boolean): ReactNode => (
      <ComposerNoticeScope scopeKey="chat-a">
        <ComposerTipArbiterProvider>
          <ComposerNoticeStack>
            {blocked ? (
              <Notice composerRank="usage-limit" data-testid="usage-limit">
                usage
              </Notice>
            ) : null}
            <Tip />
          </ComposerNoticeStack>
        </ComposerTipArbiterProvider>
      </ComposerNoticeScope>
    );
    render(composer(true));
    expect(shown()).toEqual(['usage-limit']);
    expect(impressions).toEqual([]);

    render(composer(false));
    expect(shown()).toEqual(['tip']);
  });
});
