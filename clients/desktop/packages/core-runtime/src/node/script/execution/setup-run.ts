const SETUP_SCRIPT_ROLES: ReadonlySet<string> = new Set([
  'before-setup',
  'setup',
  'after-setup',
]);

export function isSetupRun(run: {
  readonly invocation?: string;
  readonly script?: { readonly lifecycle: string };
}): boolean {
  return (
    run.invocation === 'automatic-setup' ||
    run.invocation === 'workspace-lifecycle' ||
    (run.script !== undefined && SETUP_SCRIPT_ROLES.has(run.script.lifecycle))
  );
}
