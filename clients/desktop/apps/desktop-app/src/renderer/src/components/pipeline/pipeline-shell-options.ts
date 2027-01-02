import type { ShellType } from '@canopy/execution-engine/types/pipeline';

export interface PipelineShellOption {
  value: ShellType | '';
  label: string;
}

export const PIPELINE_SHELL_OPTIONS: ReadonlyArray<{
  value: ShellType;
  label: string;
}> = [
  { value: 'bash', label: 'Bash' },
  { value: 'sh', label: 'sh' },
  { value: 'pwsh', label: 'PowerShell 7' },
  { value: 'powershell', label: 'Windows PowerShell' },
  { value: 'cmd', label: 'Command Prompt' },
  { value: 'python', label: 'Python' },
  { value: 'node', label: 'Node.js' },
  { value: 'tsx', label: 'TSX' },
];
