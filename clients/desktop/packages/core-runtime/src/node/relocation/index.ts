export * from './transition';
export * from './git';
export * from './metadata';
export * from './receipts';
export * from './runtime';
export * from './recovery';
export * from './owned-paths';
export * from './capture';

import type { RelocationTransition } from './transition';
import { movedOwnedPath, relocationTransition } from './transition';
import type { RelocationGitPlan } from './git';
import { repairRelocationGit } from './git';
import { discardRelocatedRuntime } from './runtime';
import {
  assertRelocationOwnedPathsSafe,
  repairRelocationCarriedLinks,
} from './owned-paths';
import { assertRelocationWorkingRoot } from './working-root';

export interface RelocationRepairContext {
  readonly onProgress?: (detail: string) => void;
  readonly transition: RelocationTransition;
  readonly workingRoot: string;
  readonly gitPlan: RelocationGitPlan;
  readonly replaceBacklink?: Parameters<typeof repairRelocationGit>[3];
  readonly ownedPaths: readonly string[];
  readonly carryPayloadLinks?: boolean;
  admit(): Promise<void>;
  recordAuthority(transition: RelocationTransition): Promise<void>;
  repairMetadata(): Promise<void>;
}

export function createRelocationRepairStep(): (
  context: RelocationRepairContext,
) => Promise<void> {
  return async (context): Promise<void> => {
    const transition = relocationTransition(context.transition);
    await context.admit();
    await assertRelocationWorkingRoot(transition, context.workingRoot);
    const paths = [
      ...context.ownedPaths,
      ...context.gitPlan.checkouts.flatMap((row) => [
        row.path,
        row.commonDirectory,
      ]),
    ];
    if (context.carryPayloadLinks)
      await repairRelocationCarriedLinks(
        transition,
        paths,
        context.workingRoot,
        context.gitPlan.checkouts.map((row) =>
          movedOwnedPath(transition, row.path),
        ),
        context.onProgress,
      );
    else
      await assertRelocationOwnedPathsSafe(
        transition,
        paths,
        context.workingRoot,
        false,
        undefined,
        context.onProgress,
      );
    await context.recordAuthority(transition);
    await repairRelocationGit(
      transition,
      context.gitPlan,
      context.workingRoot,
      context.replaceBacklink,
    );
    await context.repairMetadata();
    await discardRelocatedRuntime(transition, context.workingRoot);
  };
}
