import {
  formatPageUnavailableMessage,
  getPageAvailability,
} from '@/lib/navigation/page-availability';
import { useNavigationStore } from '@/stores/navigationStore';

/**
 * Open one local agent's editor over its Marketplace detail (CAN-4266).
 * Throws when the Marketplace is unavailable.
 */
export function requestAgentEditor(agentId: string): void {
  const availability = getPageAvailability('plugins');
  if (!availability.available) {
    throw new Error(formatPageUnavailableMessage(availability));
  }
  useNavigationStore.getState().openAgentReveal({ agentId, mode: 'edit' });
}
