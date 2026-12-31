import type { LiveShareComment } from '@canopy/protocol/canopy-core';
import {
  liveSharePersonKey,
  type LiveShareKeyedPerson,
  type LiveSharePerson,
} from '@canopy/protocol/live-share';
import { useEffect, useMemo, useState } from 'react';

const NONE: readonly LiveSharePerson[] = [];

/**
 * The people a viewer's bubbles name (CAN-10562). The host's hello names
 * people by key, never by email; each message carries the email its author
 * was recorded under, so the authors here are matched by hashing that email
 * with the share's id. Only people who wrote in this chat are named, and
 * nobody's email comes from the hello.
 */
export function useViewerLiveSharePeople(
  shareId: string | undefined,
  people: readonly LiveShareKeyedPerson[],
  comments: readonly LiveShareComment[],
): readonly LiveSharePerson[] {
  // The distinct authors, stable while only the messages change.
  const authorsKey = useMemo(
    () =>
      [...new Set(comments.map((comment) => comment.authorName))]
        .sort()
        .join('\n'),
    [comments],
  );
  const authors = useMemo(
    () => (authorsKey === '' ? [] : authorsKey.split('\n')),
    [authorsKey],
  );
  const [named, setNamed] = useState<readonly LiveSharePerson[]>(NONE);

  useEffect(() => {
    if (shareId === undefined || people.length === 0 || authors.length === 0) {
      setNamed(NONE);
      return undefined;
    }
    let cancelled = false;
    const byKey = new Map(people.map((person) => [person.key, person]));
    void Promise.all(
      authors.map(async (email): Promise<LiveSharePerson[]> => {
        const person = byKey.get(await liveSharePersonKey(shareId, email));
        return person === undefined
          ? []
          : [
              {
                email,
                ...(person.name !== undefined && { name: person.name }),
                ...(person.image !== undefined && { image: person.image }),
                external: person.external,
              },
            ];
      }),
    ).then(
      (results) => {
        if (!cancelled) setNamed(results.flat());
      },
      () => {
        if (!cancelled) setNamed(NONE);
      },
    );
    return (): void => {
      cancelled = true;
    };
  }, [shareId, people, authors]);

  return named;
}
