import { createContext } from 'react';

/** Optional local tactile feedback when a dragged item crosses a snap point. */
export const AlignmentFeedbackContext = createContext<(() => void) | null>(
  null,
);
