import type { LiveShareComment } from '@canopy/protocol/canopy-core';
import {
  liveSharePersonKey,
  type LiveShareKeyedPerson,
  type LiveSharePerson,
} from '@canopy/protocol/live-share';
import { useEffect, useMemo, useState } from 'react';

const NONE: readonly LiveSharePerson[] = [];

export function useViewerLiveSharePeople(
  shareId: string | undefined,
  people: readonly LiveShareKeyedPerson[],
  comments: readonly LiveShareComment[],
): readonly LiveSharePerson[] {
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
