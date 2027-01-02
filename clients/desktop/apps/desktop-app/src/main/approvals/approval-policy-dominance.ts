import type { ApprovalMode, ApprovalRule } from '@canopy/desktop-shared/types';
import { ruleMatchesCheck } from '@canopy/desktop-shared/lib/approval-engine';
import path from 'node:path';
import type {
  EffectiveApprovalPolicy,
  EffectiveApprovalRule,
  EffectiveRuleTarget,
} from './effective-approval-policy';
import { isApprovalModeDowngrade } from './live-approval-modes';

export function isRootWithin(
  outer: string | undefined,
  inner: string | undefined,
): boolean {
  if (!outer || !inner) return false;
  const base = path.resolve(outer);
  const candidate = path.resolve(inner);
  return candidate === base || candidate.startsWith(base + path.sep);
}

const hasWildcard = (value: string): boolean => /[*?]/.test(value);

function filePatternCovers(
  outer: string,
  inner: string,
  caseInsensitive: boolean,
): boolean {
  if (outer === inner) return true;
  if (!hasWildcard(inner)) {
    const rule: ApprovalRule = {
      id: 'cover',
      behavior: 'allow',
      target: { kind: 'file-write', path: outer },
      createdAt: '',
      origin: 'prompt',
    };
    return ruleMatchesCheck(
      rule,
      { kind: 'file-write', path: inner, resolvedPath: inner },
      undefined,
      caseInsensitive,
    );
  }
  if (!outer.endsWith('/**')) return false;
  const folder = outer.slice(0, -'/**'.length);
  return !hasWildcard(folder) && inner.startsWith(`${folder}/`);
}

function hostCovers(outer: string, inner: string): boolean {
  if (outer === inner) return true;
  const suffix = outer.startsWith('*.') ? outer.slice(1) : undefined;
  return (
    suffix !== undefined &&
    !hasWildcard(inner) &&
    inner.length > suffix.length &&
    inner.endsWith(suffix)
  );
}

function targetCovers(
  outer: EffectiveRuleTarget,
  inner: EffectiveRuleTarget,
  caseInsensitive: boolean,
  rooted: boolean,
): boolean {
  const sameRoot = (a: { root: string }, b: { root: string }): boolean =>
    !rooted || a.root === b.root;
  switch (inner.kind) {
    case 'file-write':
      return (
        outer.kind === 'file-write' &&
        filePatternCovers(outer.path, inner.path, caseInsensitive)
      );
    case 'command':
      return (
        outer.kind === 'command' &&
        outer.pattern === inner.pattern &&
        sameRoot(outer, inner)
      );
    case 'mcp':
      return (
        outer.kind === 'mcp' &&
        outer.server === inner.server &&
        (outer.tool === undefined || outer.tool === inner.tool) &&
        sameRoot(outer, inner)
      );
    case 'tool':
      return (
        outer.kind === 'tool' &&
        outer.toolName === inner.toolName &&
        sameRoot(outer, inner)
      );
    case 'network':
      return outer.kind === 'network' && hostCovers(outer.host, inner.host);
    case 'browser-upload':
      return (
        outer.kind === 'browser-upload' &&
        uploadCovers(outer, inner, rooted ? 'same' : 'path-same')
      );
  }
}

type UploadTarget = Extract<EffectiveRuleTarget, { kind: 'browser-upload' }>;

function uploadCovers(
  held: UploadTarget,
  wanted: UploadTarget,
  roots: 'same' | 'any' | 'path-same',
): boolean {
  if (held.origin !== wanted.origin) return false;
  const sameRoot = held.root === wanted.root;
  if (held.path === undefined) return roots !== 'same' || sameRoot;
  return held.path === wanted.path && (roots === 'any' || sameRoot);
}

function uploadGrantsHeld(
  target: EffectiveApprovalPolicy,
  bound: EffectiveApprovalPolicy,
): boolean {
  const roots = bound.mode === 'full-access' ? 'any' : 'same';
  const uploadGrants = (policy: EffectiveApprovalPolicy): UploadTarget[] =>
    withBehavior(policy, 'allow').flatMap((rule) =>
      rule.target.kind === 'browser-upload' ? [rule.target] : [],
    );
  const boundGrants = uploadGrants(bound);
  return uploadGrants(target).every((wanted) =>
    boundGrants.some((held) => uploadCovers(held, wanted, roots)),
  );
}

const withBehavior = (
  policy: EffectiveApprovalPolicy,
  behavior: ApprovalRule['behavior'],
): EffectiveApprovalRule[] =>
  policy.rules.filter((rule) => rule.behavior === behavior);

export function isApprovalPolicyWithin(
  target: EffectiveApprovalPolicy | undefined,
  bound: EffectiveApprovalPolicy | undefined,
): boolean {
  if (!target || !bound) return false;
  if (target.pathCaseInsensitive !== bound.pathCaseInsensitive) return false;
  const caseInsensitive = bound.pathCaseInsensitive;
  if (isApprovalModeDowngrade(target.mode, bound.mode)) return false;
  if (
    target.mode === 'auto' &&
    bound.mode !== 'full-access' &&
    !isRootWithin(bound.root, target.root)
  ) {
    return false;
  }
  if (!uploadGrantsHeld(target, bound)) return false;
  if (bound.mode !== 'full-access') {
    const boundAllows = withBehavior(bound, 'allow');
    const allowsHeld = withBehavior(target, 'allow').every((grant) =>
      boundAllows.some((held) =>
        targetCovers(held.target, grant.target, caseInsensitive, true),
      ),
    );
    if (
      !allowsHeld ||
      !bound.protectedFileWritePaths.every((protectedPath) =>
        target.protectedFileWritePaths.includes(protectedPath),
      ) ||
      !bound.protectedFileWriteOnlyPaths.every((protectedPath) =>
        target.protectedFileWriteOnlyPaths.includes(protectedPath),
      )
    ) {
      return false;
    }
  }
  const targetDenies = withBehavior(target, 'deny');
  return withBehavior(bound, 'deny').every((deny) =>
    targetDenies.some((held) =>
      targetCovers(held.target, deny.target, caseInsensitive, false),
    ),
  );
}

export function startedChatApprovalMode(
  callerMode: ApprovalMode,
  destinationDefaultMode: ApprovalMode,
): ApprovalMode {
  return isApprovalModeDowngrade(callerMode, destinationDefaultMode)
    ? destinationDefaultMode
    : callerMode;
}

export function inheritedDenyRules(
  ...policies: readonly EffectiveApprovalPolicy[]
): ApprovalRule[] {
  const seen = new Set<string>();
  const idUses = new Map<string, number>();
  const rules: ApprovalRule[] = [];
  for (const policy of policies) {
    for (const { anchored } of withBehavior(policy, 'deny')) {
      const key = JSON.stringify(anchored.target);
      if (seen.has(key)) continue;
      seen.add(key);
      const uses = idUses.get(anchored.id) ?? 0;
      idUses.set(anchored.id, uses + 1);
      rules.push(
        uses === 0 ? anchored : { ...anchored, id: `${anchored.id}:${uses}` },
      );
    }
  }
  return rules;
}

export function withDeniesOf(
  policy: EffectiveApprovalPolicy,
  from: EffectiveApprovalPolicy,
): EffectiveApprovalPolicy {
  return {
    ...policy,
    rules: [...policy.rules, ...withBehavior(from, 'deny')],
  };
}
