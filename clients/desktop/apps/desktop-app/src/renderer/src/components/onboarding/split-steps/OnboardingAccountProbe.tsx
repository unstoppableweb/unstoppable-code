import { useEffect } from 'react';
import { useCursorChatAvailability } from '@/hooks/useCursorChatAvailable';
import { useProviderAvailability } from '@/hooks/useProviderAvailability';
import { personalGatewaySwitch } from '@/stores/chat/defaults';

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
