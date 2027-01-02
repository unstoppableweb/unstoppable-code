'use client';

import { useCallback, useEffect, useState } from 'react';
import type { ReviewApprovalsClient } from '@canopy/app-core';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  isReviewApprovalReadinessState,
  type ReviewApprovalReadiness,
  type ReviewApprovalReadinessInput,
} from '@canopy/protocol/settings/github-review-approvals';

export const REVIEW_APPROVAL_LINK_FAILED_COPY =
  "Couldn't link GitHub. Try again.";

const READINESS_TTL_MS = 60_000;

interface CacheEntry {
  readonly value: ReviewApprovalReadiness | null;
  readonly at: number;
}

const portIds = new WeakMap<ReviewApprovalsClient, number>();
let nextPortId = 1;
const entries = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<ReviewApprovalReadiness | null>>();
const listeners = new Set<() => void>();
let generation = 0;

function portId(port: ReviewApprovalsClient): number {
  let id = portIds.get(port);
  if (id === undefined) {
    id = nextPortId;
    nextPortId += 1;
    portIds.set(port, id);
    port.subscribeAccountChange?.(invalidateReviewApprovalReadiness);
  }
  return id;
}

function inputKey(input: ReviewApprovalReadinessInput): string {
  return `${input.runOwner}|${input.repoOwner.toLowerCase()}/${input.repoName.toLowerCase()}`;
}

function cacheKey(
  port: ReviewApprovalsClient,
  input: ReviewApprovalReadinessInput,
): string {
  return `${portId(port)}|${inputKey(input)}`;
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

export function invalidateReviewApprovalReadiness(): void {
  generation += 1;
  entries.clear();
  inflight.clear();
  notify();
}

function known(result: {
  state: string;
  organizationName: string | null;
}): ReviewApprovalReadiness | null {
  return isReviewApprovalReadinessState(result.state)
    ? { state: result.state, organizationName: result.organizationName }
    : null;
}

function readReadiness(
  port: ReviewApprovalsClient,
  input: ReviewApprovalReadinessInput,
  force: boolean,
): Promise<ReviewApprovalReadiness | null> {
  const key = cacheKey(port, input);
  const pending = inflight.get(key);
  if (pending !== undefined) return pending;
  const hit = entries.get(key);
  if (!force && hit !== undefined && Date.now() - hit.at < READINESS_TTL_MS) {
    return Promise.resolve(hit.value);
  }
  const started = generation;
  const read = port.readiness(input).then((result) => {
    const value = known(result);
    if (started === generation) {
      const previous = entries.get(key);
      entries.set(key, { value, at: Date.now() });
      if (force && previous?.value?.state !== value?.state) notify();
    }
    return value;
  });
  const settled = read.finally(() => {
    if (inflight.get(key) === settled) inflight.delete(key);
  });
  inflight.set(key, settled);
  return settled;
}

function needsLink(value: ReviewApprovalReadiness | null): boolean {
  return (
    value?.state === 'connect_github' || value?.state === 'reconnect_github'
  );
}

function useReviewApprovalsPort(): ReviewApprovalsClient | null {
  const client = useOptionalCanopyClient();
  return client?.capabilities.reviewApprovalReadiness === true
    ? (client.reviewApprovals ?? null)
    : null;
}

interface Tracked {
  readonly signature: string;
  readonly inputs: readonly ReviewApprovalReadinessInput[];
}

interface Answers {
  readonly signature: string;
  readonly values: readonly (ReviewApprovalReadiness | null)[];
}

const NO_ANSWERS: readonly (ReviewApprovalReadiness | null)[] = [];
const NO_INPUTS: readonly ReviewApprovalReadinessInput[] = [];

export function useReviewApprovalReadinessList(
  inputs: readonly ReviewApprovalReadinessInput[],
): readonly (ReviewApprovalReadiness | null)[] {
  const port = useReviewApprovalsPort();
  const usable = inputs.filter((input) => input.runOwner !== 'personal');
  const signature = usable.map(inputKey).join('\n');
  const [tracked, setTracked] = useState<Tracked>({
    signature,
    inputs: usable,
  });
  if (tracked.signature !== signature) {
    setTracked({ signature, inputs: usable });
  }
  const [answers, setAnswers] = useState<Answers>({
    signature: '',
    values: NO_ANSWERS,
  });
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const listener = (): void => setTick((value) => value + 1);
    listeners.add(listener);
    return (): void => {
      listeners.delete(listener);
    };
  }, []);

  useEffect(() => {
    if (port === null || tracked.inputs.length === 0) return undefined;
    let current = true;
    void Promise.all(
      tracked.inputs.map((input) =>
        readReadiness(port, input, false).catch(() => null),
      ),
    ).then((values) => {
      if (current) setAnswers({ signature: tracked.signature, values });
    });
    return (): void => {
      current = false;
    };
  }, [port, tracked, tick]);

  const awaitingLink =
    answers.signature === tracked.signature && answers.values.some(needsLink);
  useEffect(() => {
    if (port === null || !awaitingLink) return undefined;
    const onFocus = (): void => {
      tracked.inputs.forEach((input, index) => {
        if (needsLink(answers.values[index] ?? null)) {
          void readReadiness(port, input, true).catch(() => null);
        }
      });
    };
    window.addEventListener('focus', onFocus);
    return (): void => {
      window.removeEventListener('focus', onFocus);
    };
  }, [port, awaitingLink, tracked, answers]);

  if (port === null || answers.signature !== tracked.signature) {
    return NO_ANSWERS;
  }
  return answers.values;
}

export function useReviewApprovalReadiness(
  input: ReviewApprovalReadinessInput | null,
): ReviewApprovalReadiness | null {
  const values = useReviewApprovalReadinessList(
    input === null ? NO_INPUTS : [input],
  );
  return values[0] ?? null;
}

export interface ReviewApprovalLink {
  readonly link: () => void;
  readonly busy: boolean;
  readonly error: string | null;
}

interface SharedResume {
  readonly outcome: Promise<'none' | 'linked' | 'failed'>;
  settled: boolean;
}

const resumes = new WeakMap<ReviewApprovalsClient, SharedResume>();

function sharedResume(port: ReviewApprovalsClient): SharedResume {
  const existing = resumes.get(port);
  if (existing !== undefined) return existing;
  const resume: SharedResume = {
    outcome: port.resumeLink(),
    settled: false,
  };
  resumes.set(port, resume);
  resume.outcome.then(
    (outcome) => {
      resume.settled = true;
      if (outcome === 'linked') invalidateReviewApprovalReadiness();
    },
    () => {
      resume.settled = true;
    },
  );
  return resume;
}

export function useReviewApprovalLink(): ReviewApprovalLink {
  const port = useReviewApprovalsPort();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (port === null) return undefined;
    const resume = sharedResume(port);
    if (resume.settled) return undefined;
    let current = true;
    resume.outcome.then(
      (outcome) => {
        if (outcome === 'failed' && current) {
          setError(REVIEW_APPROVAL_LINK_FAILED_COPY);
        }
      },
      () => {
        if (current) setError(REVIEW_APPROVAL_LINK_FAILED_COPY);
      },
    );
    return (): void => {
      current = false;
    };
  }, [port]);

  const link = useCallback((): void => {
    if (port === null || busy) return;
    setBusy(true);
    setError(null);
    const returnTo = `${window.location.pathname}${window.location.search}`;
    port.startLink({ returnTo }).then(
      (outcome) => {
        if (outcome === 'leaving') return;
        setBusy(false);
        if (outcome === 'linked') invalidateReviewApprovalReadiness();
      },
      () => {
        setBusy(false);
        setError(REVIEW_APPROVAL_LINK_FAILED_COPY);
      },
    );
  }, [port, busy]);

  return { link, busy, error };
}
