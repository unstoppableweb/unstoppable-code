import type { ShellType } from '@canopy/execution-engine/types/pipeline';

export function getDefaultShellForRenderer(): ShellType {
  if (typeof window === 'undefined') {
    return 'bash';
  }
  return window.platform === 'win32' ? 'powershell' : 'bash';
}
