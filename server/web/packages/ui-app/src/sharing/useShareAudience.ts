'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ShareAudience } from '@canopy/protocol/sharing';

const FALLBACK_ORDER: readonly ShareAudience[] = ['team', 'organization'];

const SELECTABLE_AUDIENCES: readonly ShareAudience[] = [
  'team',
  'organization',
  'public',
];

export interface UseShareAudienceOptions {
  offered: readonly ShareAudience[];
  availability: Partial<Record<ShareAudience, boolean>>;
  initial?: ShareAudience;
  ready?: boolean;
}

export interface UseShareAudienceResult {
  audience: ShareAudience | null;
  setAudience: (next: ShareAudience) => void;
}

function isUsable(
  audience: ShareAudience | null,
  offered: readonly ShareAudience[],
  availability: Partial<Record<ShareAudience, boolean>>,
): audience is ShareAudience {
  return (
    audience !== null &&
    audience !== 'private' &&
    offered.includes(audience) &&
    availability[audience] !== false
  );
}

function acceptsInitial(
  offered: readonly ShareAudience[],
  initial: ShareAudience | undefined,
): initial is ShareAudience {
  return (
    initial !== undefined && initial !== 'private' && offered.includes(initial)
  );
}

function soleAudience(offered: readonly ShareAudience[]): ShareAudience | null {
  const selectable = offered.filter((audience) => audience !== 'private');
  return selectable.length === 1 ? (selectable[0] ?? null) : null;
}

function onlyUsableAudience(
  offered: readonly ShareAudience[],
  availability: Partial<Record<ShareAudience, boolean>>,
): ShareAudience | null {
  const usable = SELECTABLE_AUDIENCES.filter((audience) =>
    isUsable(audience, offered, availability),
  );
  return usable.length === 1 ? (usable[0] ?? null) : null;
}

function pickInitial(
  offered: readonly ShareAudience[],
  initial: ShareAudience | undefined,
  availability: Partial<Record<ShareAudience, boolean>>,
  ready: boolean,
): ShareAudience | null {
  if (acceptsInitial(offered, initial)) return initial;
  const fallback = FALLBACK_ORDER.find((audience) =>
    isUsable(audience, offered, availability),
  );
  if (fallback) return fallback;
  const only = ready ? onlyUsableAudience(offered, availability) : null;
  if (only) return only;
  return (
    FALLBACK_ORDER.find((audience) => offered.includes(audience)) ??
    soleAudience(offered)
  );
}

export function useShareAudience({
  offered,
  availability,
  initial,
  ready = true,
}: UseShareAudienceOptions): UseShareAudienceResult {
  const [audience, setAudienceState] = useState<ShareAudience | null>(() =>
    pickInitial(offered, initial, availability, ready),
  );
  const previousInitial = useRef(initial);

  const offersTeam = offered.includes('team');
  const offersOrganization = offered.includes('organization');
  const offersPublic = offered.includes('public');
  const teamAvailable = availability.team;
  const organizationAvailable = availability.organization;
  const publicAvailable = availability.public;

  useEffect(() => {
    if (previousInitial.current === initial) return;
    previousInitial.current = initial;
    if (acceptsInitial(offered, initial)) {
      setAudienceState(initial);
    }
  }, [initial, offered]);

  useEffect(() => {
    if (!ready) return;
    const offeredList = SELECTABLE_AUDIENCES.filter(
      (candidate) =>
        (candidate === 'team' && offersTeam) ||
        (candidate === 'organization' && offersOrganization) ||
        (candidate === 'public' && offersPublic),
    );
    const current: Partial<Record<ShareAudience, boolean>> = {
      ...(teamAvailable !== undefined ? { team: teamAvailable } : {}),
      ...(organizationAvailable !== undefined
        ? { organization: organizationAvailable }
        : {}),
      ...(publicAvailable !== undefined ? { public: publicAvailable } : {}),
    };
    setAudienceState((selected) => {
      if (isUsable(selected, offeredList, current)) return selected;
      const sole = soleAudience(offeredList);
      return (
        FALLBACK_ORDER.find((candidate) =>
          isUsable(candidate, offeredList, current),
        ) ??
        (isUsable(sole, offeredList, current) ? sole : null) ??
        onlyUsableAudience(offeredList, current)
      );
    });
  }, [
    offersOrganization,
    offersPublic,
    offersTeam,
    organizationAvailable,
    publicAvailable,
    ready,
    teamAvailable,
  ]);

  const setAudience = useCallback((next: ShareAudience): void => {
    setAudienceState(next);
  }, []);

  return { audience, setAudience };
}
