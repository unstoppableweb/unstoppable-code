import { useEffect } from 'react';

export const SKILLS_CHANGED_EVENT = 'canopy:skills-changed';

class SkillsChangedEvent extends Event {
  readonly refreshes: Promise<unknown>[] = [];

  constructor() {
    super(SKILLS_CHANGED_EVENT);
  }
}

export function trackSkillsRefresh(
  event: Event,
  refresh: Promise<unknown>,
): void {
  if (event instanceof SkillsChangedEvent) event.refreshes.push(refresh);
  else void refresh.catch(() => undefined);
}

export async function notifySkillsChanged(
  options: { rejectOnFailure?: boolean } = {},
): Promise<void> {
  const event = new SkillsChangedEvent();
  window.dispatchEvent(event);
  const results = await Promise.allSettled(event.refreshes);
  if (options.rejectOnFailure) {
    const failed = results.find((result) => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }
}

export function bridgeMainSkillsChanged(
  subscribe: (listener: () => void) => () => void,
): () => void {
  return subscribe(() => {
    void notifySkillsChanged();
  });
}

export function useSkillsChangedRefresh(refresh: () => Promise<unknown>): void {
  useEffect(() => {
    const handleSkillsChanged = (event: Event): void => {
      trackSkillsRefresh(event, refresh());
    };
    window.addEventListener(SKILLS_CHANGED_EVENT, handleSkillsChanged);
    return (): void => {
      window.removeEventListener(SKILLS_CHANGED_EVENT, handleSkillsChanged);
    };
  }, [refresh]);
}
