import type { z } from 'zod';

type Issue = z.core.$ZodIssue;

function issuePath(prefix: readonly PropertyKey[], issue: Issue): string {
  return [...prefix, ...issue.path].map(String).join('.');
}

function namesField(message: string, path: string): boolean {
  return message.split(/[^\w.-]+/).some((word) => word === path);
}

function failsOnVariant(branch: readonly Issue[]): boolean {
  return branch.some((issue) =>
    issue.path.length === 0
      ? issue.code === 'invalid_union' &&
        issue.errors.length > 0 &&
        issue.errors.every(failsOnVariant)
      : issue.path.length === 1 &&
        (issue.path[0] === 'type' ||
          (issue.code === 'invalid_union' && issue.errors.length === 0)),
  );
}

function scalarAlternatives(branches: readonly Issue[][]): string | null {
  const expected: string[] = [];
  for (const [issue, ...rest] of branches) {
    if (
      issue?.code !== 'invalid_type' ||
      issue.path.length > 0 ||
      rest.length > 0
    )
      return null;
    if (!expected.includes(issue.expected)) expected.push(issue.expected);
  }
  return expected.length > 0
    ? `Invalid input: expected ${expected.join(' or ')}`
    : null;
}

export function agentActionIssueMessages(
  issues: readonly Issue[],
  prefix: readonly PropertyKey[] = [],
): string[] {
  return issues.flatMap((issue) => {
    const path = issuePath(prefix, issue);
    let message = issue.message;
    if (issue.code === 'invalid_union') {
      const branches = issue.errors.filter((branch) => !failsOnVariant(branch));
      if (branches.length === 1 && branches[0] !== undefined)
        return agentActionIssueMessages(branches[0], [
          ...prefix,
          ...issue.path,
        ]);
      message = scalarAlternatives(issue.errors) ?? message;
    }
    return path === '' || (issue.code === 'custom' && namesField(message, path))
      ? [message]
      : [`${path}: ${message}`];
  });
}
