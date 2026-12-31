'use client';

import { useState } from 'react';

/**
 * A field's text, which follows its saved value until the person edits it:
 * a saved value that changed (the page read it again) replaces untouched
 * text and leaves an edit alone.
 *
 * While `held` (the field's own save is in flight), a changed saved value
 * never replaces the text: text put back to the last saved value looks
 * untouched, and is what the person wants kept.
 */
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
