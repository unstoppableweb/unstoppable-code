import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import type { CoreScriptCommandShell } from '@canopy/protocol/canopy-core';

export type ScriptCommandShell = CoreScriptCommandShell;

export interface ScriptShellHost {
  platform(): string;
  findExecutable(name: string): string | null;
  findExecutableInEnvironment?(
    name: string,
    environment: Readonly<Record<string, string | undefined>>,
  ): string | null;
  windowsGitBash(): string | null;
  cmdCommandLine(scriptPath: string): string;
  loginShell(): string | undefined;
  comSpec(): string | undefined;
}

export interface ScriptShellCommand {
  command: string;
  args: string[];
  cleanup?: () => void;
}

function buildPowerShellScript(script: string): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    script,
    '$canopyLastSuccess = $?',
    '$canopyLastExitCode = $LASTEXITCODE',
    'if (-not $canopyLastSuccess) {',
    '  if ($canopyLastExitCode -is [int] -and $canopyLastExitCode -ne 0) { exit $canopyLastExitCode }',
    '  exit 1',
    '}',
    'exit 0',
    '',
  ].join('\n');
}

export function buildScriptShellCommand(
  host: ScriptShellHost,
  script: string,
  shell?: ScriptCommandShell,
  options?: {
    interactive?: boolean;
    environment?: Readonly<Record<string, string | undefined>>;
  },
): ScriptShellCommand {
  const platform = host.platform();
  if (platform === 'win32') {
    const requestedShell = shell?.windows;
    const environment = options?.environment;
    const find = (name: string): string | null =>
      (environment && host.findExecutableInEnvironment?.(name, environment)) ||
      host.findExecutable(name);
    if (requestedShell === 'bash') {
      const bash = host.windowsGitBash();
      if (bash === null) {
        throw new Error('Git Bash is not available on this Windows machine.');
      }
      return { command: bash, args: ['-lc', script] };
    }

    const tempDir = mkdtempSync(join(tmpdir(), 'canopy-script-'));
    const cleanup = (): void => {
      rmSync(tempDir, { recursive: true, force: true });
    };
    const defaultPowerShell =
      requestedShell === undefined
        ? (find('pwsh.exe') ?? find('powershell.exe'))
        : null;
    if (requestedShell === 'powershell' || defaultPowerShell) {
      const pwsh =
        requestedShell === 'powershell'
          ? (find('pwsh.exe') ?? find('powershell.exe') ?? 'powershell.exe')
          : defaultPowerShell;
      const scriptPath = join(tempDir, 'canopy-script.ps1');
      writeFileSync(scriptPath, buildPowerShellScript(script), 'utf8');
      return {
        command: pwsh ?? 'powershell.exe',
        args: [
          '-NoLogo',
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          scriptPath,
        ],
        cleanup,
      };
    }
    const scriptPath = join(tempDir, 'canopy-script.cmd');
    writeFileSync(scriptPath, script, 'utf8');
    return {
      command: host.comSpec() || 'cmd.exe',
      args: ['/d', '/s', '/c', host.cmdCommandLine(scriptPath)],
      cleanup,
    };
  }

  if (platform === 'linux') {
    const requestedShell = shell?.linux ?? 'bash';
    const resolvedShell = host.findExecutable(requestedShell);
    if (requestedShell === 'zsh' && resolvedShell === null) {
      throw new Error(
        'zsh configured in shell.linux is not available on PATH. Install zsh or change shell.linux to "bash".',
      );
    }
    return {
      command: resolvedShell ?? '/bin/bash',
      args: [options?.interactive === false ? '-l' : '-li', '-c', script],
    };
  }

  const requestedShell = platform === 'darwin' ? shell?.mac : undefined;
  const runShell = options?.environment?.SHELL;
  const command = requestedShell
    ? (host.findExecutable(requestedShell) ?? `/bin/${requestedShell}`)
    : (runShell && isAbsolute(runShell) ? runShell : undefined) ||
      host.loginShell() ||
      '/bin/bash';
  return {
    command,
    args: [options?.interactive === false ? '-l' : '-li', '-c', script],
  };
}
