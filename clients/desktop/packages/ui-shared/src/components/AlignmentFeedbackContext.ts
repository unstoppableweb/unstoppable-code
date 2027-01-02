import { createContext } from 'react';

export const AlignmentFeedbackContext = createContext<(() => void) | null>(
  null,
);
