import { useEffect } from 'react';
import { useCursorChatAvailability } from '@/hooks/useCursorChatAvailable';
import { useProviderAvailability } from '@/hooks/useProviderAvailability';
import { personalGatewaySwitch } from '@/stores/chat/defaults';

/**
 * Reports whether the account step has something connected that can run the
 * bot (CAN-10443): an agent signed in on this computer (Claude, Codex,
 * Cursor, Copilot, OpenCode, Antigravity), AI Credits that can pay for
 * Claude or Codex, or a Personal AI gateway. It reads the shared, cached
 * connection facts the model picker uses and adds no IPC. A read still
 * settling counts as not connected.
 *
 * Mounted only once the terms are recorded, as the project scan is: nothing
 * is read before the person agrees. The account step's rows read the same
 * facts.
 */
export function OnboardingAccountProbe({
  onChange,
}: {
  readonly onChange: (connected: boolean) => void;
}): null {
  const availability = useProviderAvailability();
  const cursor = useCursorChatAvailability(true) === true;
  const connected =
    availability.claude.nativeAuth ||
    availability.codex.nativeAuth ||
    availability.claude.creditsEligible ||
    availability.codex.creditsEligible ||
    availability.copilot.nativeAuth ||
    availability.opencode.nativeAuth ||
    availability.antigravity.nativeAuth ||
    cursor ||
    personalGatewaySwitch().keyHeld;
  useEffect(() => {
    onChange(connected);
  }, [connected, onChange]);
  return null;
}
