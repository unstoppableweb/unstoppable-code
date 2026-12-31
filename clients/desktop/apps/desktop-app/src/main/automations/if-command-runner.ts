import {
  runAutomationIfCommand as runIfCommand,
  type AutomationIfCommandResult,
} from '@canopy/core-runtime/node/automation/if-command';
import { runCommandGate } from '../lib/script-execution';

export function runAutomationIfCommand(args: {
  command: string;
  signal?: AbortSignal;
}): Promise<AutomationIfCommandResult> {
  return runIfCommand({ ...args, runProcess: runCommandGate });
}
