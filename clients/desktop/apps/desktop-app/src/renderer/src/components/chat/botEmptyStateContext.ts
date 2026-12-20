/**
 * What an empty, loaded Bot chat shows instead of the generic placeholder
 * (the Bot's traits, CAN-10611). Null without a provider, so other chats
 * keep their placeholder.
 */
import { createContext, type ReactNode } from 'react';

export const BotEmptyStateContext = createContext<ReactNode>(null);
