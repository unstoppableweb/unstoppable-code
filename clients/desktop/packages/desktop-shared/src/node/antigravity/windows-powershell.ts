import { win32 } from 'node:path';

const POWERSHELL = 'System32/WindowsPowerShell/v1.0/powershell.exe';
const MODULES = 'System32/WindowsPowerShell/v1.0/Modules';

const PLAIN_DRIVE_PATH = /^[A-Za-z]:(\\[A-Za-z0-9_.-]+)+$/;

export function windowsSystemRoot(): string {
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? '';
  if (!PLAIN_DRIVE_PATH.test(root))
    throw new Error(
      "Google chats can't start because Windows PowerShell wasn't found.",
    );
  return root;
}

export function windowsPowerShellExecutable(): string {
  return win32.join(windowsSystemRoot(), POWERSHELL);
}

export function windowsPowerShellModulePath(): string {
  return win32.join(windowsSystemRoot(), MODULES);
}

export function windowsPowerShellArguments(script: string): string[] {
  return [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64'),
  ];
}
