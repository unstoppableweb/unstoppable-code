'use client';

import { useState } from 'react';

export function useFollowingDraft(
  saved: string,
  held = false,
): [string, (next: string) => void] {
  const [draft, setDraft] = useState(saved);
  const [followed, setFollowed] = useState(saved);
  if (followed !== saved) {
    setFollowed(saved);
    if (draft === followed && !held) setDraft(saved);
  }
  return [draft, setDraft];
}
