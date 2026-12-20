/**
 * Content a host shows after a transcript's last row, inside the same
 * reading column (the New Bot setup's steps). Null without a provider, so
 * other chats are unchanged. Hosts memoise the node: a new value re-renders
 * the message list.
 */
import { createContext, type ReactNode } from 'react';

export const TranscriptFooterContext = createContext<ReactNode>(null);
