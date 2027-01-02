import { execFileSync } from 'node:child_process';

const DEMO_IDENTITY = [
  ['user.name', 'Canopy Demo'],
  ['user.email', 'canopy-demo@example.invalid'],
];

export function clearDemoGitIdentity(cwd = process.cwd()) {
  const git = (...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  try {
    if (
      !DEMO_IDENTITY.every(
        ([key, value]) => git('config', '--local', '--get-all', key) === value,
      )
    )
      return false;
  } catch {
    return false;
  }
  for (const [key] of DEMO_IDENTITY) git('config', '--local', '--unset', key);
  return true;
}
