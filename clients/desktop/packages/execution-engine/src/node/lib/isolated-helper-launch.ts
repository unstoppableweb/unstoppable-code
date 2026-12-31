import type { ClaudeModAdmissionLaunch } from '../plugins/claude-mod-admission';

export function isIsolatedHelperOmittedEnv(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    upper === 'CLAUDE_CODE_PLUGIN_DIRS' ||
    upper === 'CLAUDE_MOD_ADMISSION' ||
    upper.endsWith('_CLAUDE_MOD_ADMISSION')
  );
}

export function isolatedHelperClaudeModAdmission(
  cwd: string,
): ClaudeModAdmissionLaunch {
  return {
    version: 1,
    cwd,
    settingSources: [],
    settings: { env: { CLAUDE_CODE_PLUGIN_DIRS: '' } },
    plugins: [],
    skippedMods: [],
  };
}
