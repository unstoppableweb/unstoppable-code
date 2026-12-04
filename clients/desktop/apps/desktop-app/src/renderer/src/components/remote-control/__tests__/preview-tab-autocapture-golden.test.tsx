/** @jest-environment jsdom */
/**
 * CAN-8744: a preview dock tab's label is the paired computer's page title or
 * local address. Its tab button carries the replay mask (`TabBarItem.replay`),
 * so a click on the tab, on its label or on the button's padding, sends no
 * label text in PostHog click autocapture: the real TabBar renders the tab,
 * and the real outbound sanitizer runs on the `$elements` chain PostHog
 * builds for the click.
 */
import '../../../cloud-chats/__tests__/jsdom-globals';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { sanitizePostHogEvent } from '@canopy/desktop-instrumentation/posthog-privacy';
import { TabBar } from '@canopy/ui-shared/primitives/TabBar';

const PRIVATE = 'secret-project';
const LABEL = `Studio admin - localhost:5173/${PRIVATE}`;

/**
 * PostHog's innermost-first `$elements` chain for a click on `target`, as the
 * pinned SDK builds it: a click inside a button or link counts as a click on
 * that control, which records its text with its nested spans; every other
 * element records only its own text nodes.
 */
function clickChain(target: Element): Record<string, unknown>[] {
  const elements: Record<string, unknown>[] = [];
  for (
    let node: Element | null = target.closest('button, a') ?? target;
    node && node !== document.body;
    node = node.parentElement
  ) {
    const control = node.tagName === 'BUTTON' || node.tagName === 'A';
    const ownText = Array.from(node.childNodes)
      .filter((child) => child.nodeType === Node.TEXT_NODE)
      .map((child) => child.textContent ?? '')
      .join('');
    const entry: Record<string, unknown> = {
      tag_name: node.tagName.toLowerCase(),
      $el_text: control ? (node.textContent ?? '') : ownText,
    };
    for (const attr of Array.from(node.attributes))
      entry[`attr__${attr.name}`] = attr.value;
    elements.push(entry);
  }
  return elements;
}

describe('preview tab labels in click autocapture (CAN-8744)', () => {
  it('sends no masked tab label for a click on the label or on the padding', () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <TabBar
          items={[
            { id: 'admin', label: LABEL, replay: 'mask' },
            { id: 'home', label: 'Home', replay: 'mask' },
          ]}
          value="admin"
          onChange={(): void => undefined}
          label="Preview tabs"
        />,
      );
    });
    const button = container.querySelector('button[role="tab"]');
    const label = button?.querySelector('span');
    if (!button || !label) throw new Error('The tab did not render.');
    for (const [where, target] of [
      ['padding', button],
      ['label', label],
    ] as const) {
      const sanitized = sanitizePostHogEvent({
        event: '$autocapture',
        properties: {
          $event_type: 'click',
          $el_text: (target.closest('button, a') ?? target).textContent ?? '',
          $elements: clickChain(target),
        },
      });
      expect([where, JSON.stringify(sanitized).includes(PRIVATE)]).toEqual([
        where,
        false,
      ]);
    }
    act(() => root.unmount());
    container.remove();
  });
});
