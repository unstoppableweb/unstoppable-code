import type { ScriptDefinition } from '@canopy/protocol/scripts';

const MAX_SETUP_COMMAND_CHARACTERS = 4_000;

export interface DelegationSetupScript {
  readonly name: string;
  readonly definition: ScriptDefinition;
}

function boundedCommand(command: string): string {
  return command.length <= MAX_SETUP_COMMAND_CHARACTERS
    ? command
    : `${command.slice(0, MAX_SETUP_COMMAND_CHARACTERS)}\n# (command truncated; read the project's script configuration for the rest)`;
}

function describeScript(
  script: DelegationSetupScript,
  windows: boolean,
): string {
  const shell = windows
    ? script.definition.shell?.windows
    : script.definition.shell?.mac;
  return [
    `${script.name}${shell ? ` (configured shell: ${shell})` : ''}${
      script.definition.interactive
        ? ' — configured as interactive and may prompt for input; run it only if it can finish unattended, otherwise report that setup is required'
        : ''
    }:`,
    '```',
    boundedCommand(script.definition.command.trim()),
    '```',
  ].join('\n');
}

export function isolatedDelegationSetupHint(
  setupScripts: readonly DelegationSetupScript[],
  harness:
    | 'claude'
    | 'codex'
    | 'cursor'
    | 'copilot'
    | 'antigravity'
    | 'opencode',
  windows: boolean,
): string | undefined {
  if (!setupScripts.length) return undefined;
  const run =
    harness === 'antigravity'
      ? 'Before building or testing, run the setup script with run_command from this working directory and confirm it completes. Do not detach background processes, and wait for each command to finish. Commands follow the parent approval policy.'
      : harness === 'opencode'
        ? 'Before building or testing, run the setup script with bash from this working directory and confirm it completes. Do not detach background processes. Commands follow the parent approval policy.'
        : harness === 'copilot'
          ? 'Before building or testing, run the setup script with bash or powershell from this working directory and confirm it completes. Use read_bash or read_powershell to check a running command. Do not detach background processes. Commands follow the parent approval policy.'
          : harness === 'cursor'
            ? 'Before building or testing, run the setup script with Shell from this working directory and confirm it completes. Do not detach background processes. Commands follow the parent approval policy.'
            : harness === 'claude'
              ? 'Start the setup script now with Bash from this working directory, using run_in_background: true. Continue with read-only work meanwhile. You are notified when it finishes, and you can Read the output file the Bash result reports; confirm it succeeded before you build, run, or test anything that needs it. Background tasks end with this run.'
              : 'Before you build, run, or test anything that needs them, start the setup script from this working directory with exec_command. If it is still running when the call returns, continue with read-only work and poll its session with write_stdin until it finishes. Your shell sandbox blocks network access and writes outside your granted paths, so if setup cannot complete, report the missing dependencies instead of working around the sandbox.';
  return [
    `Isolated worktree setup: this working directory is a fresh checkout of the parent's last commit. The parent's uncommitted changes are not included, and the project's setup script has not run here, so dependencies and generated files may be missing. ${run}`,
    setupScripts.length === 1
      ? 'Setup script:'
      : 'Setup scripts, in the order worktree setup runs them:',
    ...setupScripts.map((script) => describeScript(script, windows)),
    'These scripts were configured for the parent worktree. If one relies on app-provided environment variables that are unset here, adapt the invocation rather than editing the script, and report any setup failure in your result.',
  ].join('\n\n');
}
