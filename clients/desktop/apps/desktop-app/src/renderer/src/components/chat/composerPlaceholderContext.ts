/**
 * A host's placeholder for the chat composer (the New Bot setup's step
 * hints). Null without a provider, so the composer keeps its own
 * placeholder. A running turn, an approval or a prompt suggestion still
 * wins over it.
 */
import { createContext } from 'react';

export const ComposerPlaceholderContext = createContext<string | null>(null);
