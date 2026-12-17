import { memo, type JSX } from 'react';
import { SteerIcon } from '../../icons';
import { CHAT_META_TEXT_CLASS } from '../../primitives/control-button-shared';

/**
 * True when a neutral Portal message carries the picked-up steering marker
 * for an input the provider consumed *inside* a running turn.
 *
 * A steer picked up after its turn already settled starts a brand new turn
 * (`data.startsTurn === true`), so it is an ordinary prompt and must not wear
 * the "Steered" title — it anchors its own turn group the same way a typed
 * message does.
 */
export function hasSteeringChatPart(parts: unknown): boolean {
  return (
    Array.isArray(parts) &&
    parts.some((part: unknown) => {
      if (
        typeof part !== 'object' ||
        part === null ||
        Array.isArray(part) ||
        !('kind' in part) ||
        part.kind !== 'steering'
      ) {
        return false;
      }
      const data: unknown = 'data' in part ? part.data : undefined;
      return !(
        typeof data === 'object' &&
        data !== null &&
        'startsTurn' in data &&
        data.startsTurn === true
      );
    })
  );
}

/**
 * Title row above a user message once the running turn picked its steer up.
 * A steer still waiting reads "Steering…" in its delivery row instead
 * (CAN-10306).
 */
export const SteeringTitle = memo(function SteeringTitle(): JSX.Element {
  return (
    <span
      data-testid="steering-title"
      className={`pb-1 flex items-center gap-1.5 ${CHAT_META_TEXT_CLASS}`}
    >
      <SteerIcon
        data-testid="steering-title-icon"
        size="sm"
        className="shrink-0"
      />
      <span>Steered</span>
    </span>
  );
});
