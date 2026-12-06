import { createContext, useContext } from 'react';

/**
 * Which of Messaging apps' two lists a row is drawn in, so a linked row can
 * mark its logo. `null` outside the section (a row in a lab or a story).
 */
export const MessagingAppListContext = createContext<
  'connected' | 'available' | null
>(null);

export function useMessagingAppList(): 'connected' | 'available' | null {
  return useContext(MessagingAppListContext);
}
