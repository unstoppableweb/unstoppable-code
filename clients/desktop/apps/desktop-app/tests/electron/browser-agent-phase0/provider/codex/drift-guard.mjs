export const DELEGATION_PROFILE_SOURCES = Object.freeze([
  'packages/desktop-shared/src/node/delegation/codex-command-environment.ts',
  'apps/core-daemon/src/agent-delegated-children.ts',
]);

export const PROBE_CONFIG_ARGS = Object.freeze([
  '-c',
  'features.hooks=false',
  '-c',
  'features.apps=false',
]);

export function extractDelegationConfigArgs(source) {
  const match =
    /export function delegationCodexConfigArgs\(\): string\[\] \{\s*return \[([^\]]*)\];/.exec(
      source,
    );
  if (!match) return null;
  return [...match[1].matchAll(/'([^']*)'|"([^"]*)"/g)].map(
    (m) => m[1] ?? m[2],
  );
}

export function checkDelegationProfileDrift(source) {
  const problems = [];
  const extracted = extractDelegationConfigArgs(source);
  if (!extracted)
    problems.push(
      'delegationCodexConfigArgs literal not found in codex-command-environment.ts',
    );
  else if (JSON.stringify(extracted) !== JSON.stringify(PROBE_CONFIG_ARGS))
    problems.push(
      `configArgs differ: source ${JSON.stringify(extracted)} vs probe ${JSON.stringify(PROBE_CONFIG_ARGS)}`,
    );
  const profileBlock =
    /profile: \{([\s\S]*?configArgs: delegationCodexConfigArgs\(\),)/.exec(
      source,
    )?.[1] ?? '';
  if (!/environmentPolicy: 'restricted'/.test(profileBlock))
    problems.push("profile no longer has environmentPolicy: 'restricted'");
  if (!/includeCanopySecrets: false/.test(profileBlock))
    problems.push('profile no longer has includeCanopySecrets: false');
  if (!/:delegation`/.test(profileBlock))
    problems.push(
      'profile no longer uses the :delegation logical workspace environment suffix',
    );
  return {
    status: problems.length === 0 ? 'pass' : 'fail',
    extracted,
    problems,
  };
}
