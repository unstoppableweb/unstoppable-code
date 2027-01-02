import { createContext, useContext } from 'react';

export const MessagingAppListContext = createContext<
  'connected' | 'available' | null
>(null);

export function useMessagingAppList(): 'connected' | 'available' | null {
  return useContext(MessagingAppListContext);
}
