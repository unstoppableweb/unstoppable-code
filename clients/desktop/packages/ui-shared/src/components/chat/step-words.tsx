import type { JSX } from 'react';
import type { RemoteControlChatToolFamily } from './tool-display-info';
import { isPlanFileWrite } from './exit-plan-mode-plan';
import {
  AgentIcon,
  DocumentIcon,
  GlobeIcon,
  GraphIcon,
  MagnifyingGlassIcon,
  QuestionMarkIcon,
  TaskIcon,
  TerminalIcon,
  WrenchIcon,
} from '../../icons';
import {
  DocumentPencilIcon,
  KeyIcon,
  LightbulbIcon,
  PlanModeIcon,
} from '../../icons/AppIcons';
import { isRequestSecretsToolName } from './request-secrets-display';
import {
  isRunWithSecretsToolName,
  isWriteSecretsFileToolName,
} from './secret-use-display';

export type StepKind =
  | 'thinking'
  | 'search'
  | 'read'
  | 'edit'
  | 'plan'
  | 'command'
  | 'graph'
  | 'web'
  | 'tasks'
  | 'agent'
  | 'question'
  | 'secrets'
  | 'other';

export type PlanWriteStatus = 'pending' | 'failed' | 'interrupted';
type StepPhraseKind = StepKind | PlanWriteStatus;
export type StepCount = readonly [StepKind, number, PlanWriteStatus?];

const PLAN_STATUS_PHRASES: Record<PlanWriteStatus, (count: number) => string> =
  {
    pending: (count) => `writing a plan${timesSuffix(count)}`,
    failed: (count) => `couldn't write a plan${timesSuffix(count)}`,
    interrupted: (count) => `plan write interrupted${timesSuffix(count)}`,
  };

function countOf(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function timesSuffix(count: number): string {
  return count === 1 ? '' : ` ${count} times`;
}

const STEP_PHRASES: Record<StepPhraseKind, (count: number) => string> = {
  ...PLAN_STATUS_PHRASES,
  thinking: () => 'thought',
  search: (count) => `searched ${count === 1 ? 'once' : `${count} times`}`,
  read: (count) => `read ${countOf(count, 'file', 'files')}`,
  edit: (count) => `edited ${countOf(count, 'file', 'files')}`,
  plan: (count) =>
    count === 1 ? 'wrote a plan' : `wrote the plan ${count} times`,
  command: (count) => `ran ${countOf(count, 'command', 'commands')}`,
  graph: () => 'checked the code graph',
  web: () => 'used the web',
  tasks: () => 'updated the task list',
  agent: (count) => `ran ${countOf(count, 'agent', 'agents')}`,
  question: (count) =>
    `asked ${count === 1 ? 'a question' : `${count} questions`}`,
  secrets: (count) => `requested secrets${timesSuffix(count)}`,
  other: (count) => `used ${countOf(count, 'tool', 'tools')}`,
};

export function describeStepCounts(counts: Iterable<StepCount>): string {
  const merged = new Map<StepPhraseKind, number>();
  for (const [kind, count, status] of counts) {
    const key = kind === 'plan' && status ? status : kind;
    if (count > 0) merged.set(key, (merged.get(key) ?? 0) + count);
  }
  if (merged.size > 1) merged.delete('thinking');
  const sentence = Array.from(merged, ([kind, count]) =>
    STEP_PHRASES[kind](count),
  ).join(', ');
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

function oneOrMany(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

const STEP_KIND_PHRASES: Record<StepPhraseKind, (count: number) => string> = {
  ...PLAN_STATUS_PHRASES,
  thinking: () => 'thought',
  search: () => 'searched the code',
  read: (count) => oneOrMany(count, 'read a file', 'read files'),
  edit: (count) => oneOrMany(count, 'edited a file', 'edited files'),
  plan: (count) =>
    count === 1 ? 'wrote a plan' : `wrote the plan ${count} times`,
  command: (count) => oneOrMany(count, 'ran a command', 'ran commands'),
  graph: () => 'checked the code graph',
  web: () => 'used the web',
  tasks: () => 'updated the task list',
  agent: (count) => oneOrMany(count, 'ran an agent', 'ran agents'),
  question: (count) => oneOrMany(count, 'asked a question', 'asked questions'),
  secrets: () => 'requested secrets',
  other: (count) => oneOrMany(count, 'used a tool', 'used tools'),
};

export function describeStepKinds(counts: Iterable<StepCount>): string {
  const merged = new Map<StepPhraseKind, number>();
  for (const [kind, count, status] of counts) {
    const key = kind === 'plan' && status ? status : kind;
    if (count > 0) merged.set(key, (merged.get(key) ?? 0) + count);
  }
  if (merged.size > 1) merged.delete('thinking');
  const sentence = Array.from(merged, ([kind, count]) =>
    STEP_KIND_PHRASES[kind](count),
  ).join(', ');
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

export function stepKindOfToolFamily(
  family: RemoteControlChatToolFamily,
): StepKind {
  switch (family) {
    case 'grep':
    case 'glob':
      return 'search';
    case 'read':
      return 'read';
    case 'edit':
    case 'write':
      return 'edit';
    case 'bash':
    case 'script-output':
      return 'command';
    case 'graph':
      return 'graph';
    case 'web':
      return 'web';
    case 'todo':
      return 'tasks';
    case 'ask-user':
      return 'question';
    default:
      return 'other';
  }
}

export function stepKindOfToolCall({
  toolName,
  family,
  input,
}: {
  readonly toolName: string;
  readonly family: RemoteControlChatToolFamily;
  readonly input: unknown;
}): StepKind {
  if (isPlanFileWrite(toolName, input)) return 'plan';
  if (isRequestSecretsToolName(toolName)) return 'secrets';
  if (isRunWithSecretsToolName(toolName)) return 'command';
  if (isWriteSecretsFileToolName(toolName)) return 'edit';
  return stepKindOfToolFamily(family);
}

export function stepKindIcon(kind: StepKind): JSX.Element {
  switch (kind) {
    case 'thinking':
      return <LightbulbIcon />;
    case 'search':
      return <MagnifyingGlassIcon />;
    case 'read':
      return <DocumentIcon />;
    case 'edit':
      return <DocumentPencilIcon />;
    case 'plan':
      return <PlanModeIcon />;
    case 'command':
      return <TerminalIcon />;
    case 'graph':
      return <GraphIcon />;
    case 'web':
      return <GlobeIcon />;
    case 'tasks':
      return <TaskIcon />;
    case 'agent':
      return <AgentIcon />;
    case 'question':
      return <QuestionMarkIcon />;
    case 'secrets':
      return <KeyIcon />;
    default:
      return <WrenchIcon />;
  }
}
