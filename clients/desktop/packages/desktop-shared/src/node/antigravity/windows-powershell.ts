import { win32 } from 'node:path';

const POWERSHELL = 'System32/WindowsPowerShell/v1.0/powershell.exe';
const MODULES = 'System32/WindowsPowerShell/v1.0/Modules';

/**
 * A drive path made only of characters cmd.exe passes through unquoted. The
 * approval hook embeds the resolved PowerShell path in a `cmd /c` command
 * line without quotes, so a root with a space or a metacharacter is refused
 * instead of quoted.
 */
const PLAIN_DRIVE_PATH = /^[A-Za-z]:(\\[A-Za-z0-9_.-]+)+$/;

/**
 * This process's %SystemRoot%, never a launch's supplied environment: a
 * workflow input must not choose which PowerShell verifies the executable or
 * gates native tools.
 */
export function windowsSystemRoot(): string {
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '';
  if (!PLAIN_DRIVE_PATH.test(root))
    throw new Error(
      "Google chats can't start because Windows PowerShell wasn't found.",
    );
  return root;
}

/** Windows PowerShell 5.1, present at this path on every supported Windows. */
export function windowsPowerShellExecutable(): string {
  return win32.join(windowsSystemRoot(), POWERSHELL);
}

/** The system module directory only, so no other module can shadow a cmdlet. */
export function windowsPowerShellModulePath(): string {
  return win32.join(windowsSystemRoot(), MODULES);
}

/** An encoded command needs no quoting and is not subject to execution policy. */
export function windowsPowerShellArguments(script: string): string[] {
  return [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64'),
  ];
}
