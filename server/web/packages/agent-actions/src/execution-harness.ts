import type { AgentExecutionHarness } from '@canopy/protocol/models';
import { z } from 'zod';

export const AGENT_EXECUTION_HARNESSES = [
  'claude',
  'codex',
  'cursor',
  'copilot',
  'opencode',
  'antigravity',
] as const satisfies readonly AgentExecutionHarness[];

type ListedHarness = (typeof AGENT_EXECUTION_HARNESSES)[number];
const _everyHarnessListed: Exclude<
  AgentExecutionHarness,
  ListedHarness
> extends never
  ? true
  : never = true;
void _everyHarnessListed;

export const agentExecutionHarnessSchema = z.enum(AGENT_EXECUTION_HARNESSES);
