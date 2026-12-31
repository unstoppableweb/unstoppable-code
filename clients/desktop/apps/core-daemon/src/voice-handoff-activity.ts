import type { VoiceActivityStep } from '@canopy/core-runtime/voice';
import { toolFileDetail } from '@canopy/core-runtime/voice';
import { getToolCategory, parseMcpToolName } from './chat-host-ports';
import type {
  PersistedChatBlock,
  PersistedChatMessage,
} from './voice-chat-reads';
import type { VoiceTranscriptReads } from './voice-chat-reads';

const ACTIVITY_PAGES = 3;
const ACTIVITY_TOOL_STEPS = 6;
const LABEL_MAX_CHARS = 120;
const TEXT_MAX_CHARS = 160;
const QUERY_MAX_CHARS = 60;
const SUBCOMMAND = /^[a-z][a-z0-9:_-]{0,30}$/iu;
const SUBCOMMAND_PROGRAMS: ReadonlySet<string> = new Set([
  'bun',
  'cargo',
  'deno',
  'docker',
  'gh',
  'git',
  'go',
  'kubectl',
  'npm',
  'pnpm',
  'poetry',
  'turbo',
  'uv',
  'yarn',
]);
const PROGRAM = /^[a-z0-9][a-z0-9._+-]{0,40}$/iu;
const PROGRAM_PATH = /^[a-z0-9._+~/-]+$/iu;
const ENV_ASSIGNMENT = /^[a-z_][a-z0-9_]*=/iu;

type ToolUseBlock = Extract<PersistedChatBlock, { type: 'tool_use' }>;

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/gu, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function inputObject(input: unknown): object | null {
  let value: unknown = input;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : null;
}

function stringField(
  input: object | null,
  keys: readonly string[],
): string | undefined {
  if (input === null) return undefined;
  for (const key of keys) {
    const field: unknown = Reflect.get(input, key);
    if (typeof field === 'string' && field.trim()) return field;
  }
  return undefined;
}

function webLabel(input: object | null): string {
  const url = stringField(input, ['url']);
  if (url !== undefined) {
    try {
      const host = new URL(url.trim()).hostname;
      return host ? `fetch ${host}` : 'look something up online';
    } catch {
      return 'look something up online';
    }
  }
  const query = stringField(input, ['query', 'q']);
  return query === undefined
    ? 'look something up online'
    : `web search for ${oneLine(query, QUERY_MAX_CHARS)}`;
}

function commandText(input: object | null): string | undefined {
  if (input === null) return undefined;
  const field: unknown =
    Reflect.get(input, 'command') ?? Reflect.get(input, 'cmd');
  if (typeof field === 'string') return field;
  if (
    Array.isArray(field) &&
    field.every((part): part is string => typeof part === 'string')
  )
    return field.join(' ');
  return undefined;
}

function bashLabel(input: object | null): string {
  const command = commandText(input)?.split(/\r?\n/u)[0];
  if (command === undefined) return 'run a command';
  const tokens = command.trim().split(/\s+/u);
  while (tokens.length > 0 && ENV_ASSIGNMENT.test(tokens[0] ?? ''))
    tokens.shift();
  const first = tokens[0];
  if (first === undefined || !PROGRAM_PATH.test(first)) return 'run a command';
  const program = first.split('/').pop();
  if (program === undefined || !PROGRAM.test(program)) return 'run a command';
  const subcommand = tokens[1];
  return subcommand !== undefined &&
    SUBCOMMAND_PROGRAMS.has(program.toLowerCase()) &&
    SUBCOMMAND.test(subcommand)
    ? `run ${program} ${subcommand}`
    : `run ${program}`;
}

function mcpLabel(toolName: string): string {
  const parsed = parseMcpToolName(toolName);
  return parsed === null
    ? 'use a tool'
    : oneLine(`use ${parsed.server} ${parsed.tool}`, LABEL_MAX_CHARS);
}

function toolLabel(block: ToolUseBlock, worktreePath?: string): string | null {
  const shownName = block.display?.toolName.trim() || block.toolName;
  const rawInput = block.display?.input ?? block.input;
  const input = inputObject(rawInput);
  let category = getToolCategory(block.toolName);
  if (category === 'other') category = getToolCategory(shownName);
  switch (category) {
    case 'read':
    case 'readLines': {
      const path = toolFileDetail(rawInput, worktreePath);
      return path === undefined ? 'read a file' : `read ${path}`;
    }
    case 'writeEdit':
    case 'fileEdit':
    case 'fileAdd':
    case 'fileDelete': {
      const path = toolFileDetail(rawInput, worktreePath);
      return path === undefined ? 'edit a file' : `edit ${path}`;
    }
    case 'search':
    case 'grep': {
      const pattern = stringField(input, ['pattern', 'query', 'regex']);
      return pattern === undefined
        ? 'search the code'
        : `search for ${oneLine(pattern, QUERY_MAX_CHARS)}`;
    }
    case 'web':
      return webLabel(input);
    case 'bash':
      return bashLabel(input);
    case 'mcp':
      return mcpLabel(block.toolName);
    case 'agent':
      return 'delegate a subtask';
    case 'graph':
      return 'look through the code graph';
    case 'plan':
    case 'tasks':
      return 'plan the work';
    case 'askUser':
      return null;
    default:
      return 'use a tool';
  }
}

function delegationRunning(status: string): boolean {
  return /^(?:pending|running|in_?progress)$/iu.test(status);
}

function lastSentence(text: string): string {
  const sentences = text
    .replace(/\s+/gu, ' ')
    .trim()
    .split(/(?<=[.!?])\s+/u)
    .filter((sentence) => sentence.length > 0);
  return sentences[sentences.length - 1] ?? '';
}

export function voiceActivitySteps(
  messages: readonly PersistedChatMessage[],
  messageId: string,
  worktreePath?: string,
): VoiceActivityStep[] {
  const start = messages.findIndex(
    (message) => message.role === 'user' && message.id === messageId,
  );
  if (start < 0) return [];
  const turn = messages.slice(start + 1);
  const finished = new Set<string>();
  for (const message of turn)
    for (const block of message.blocks)
      if (block.type === 'tool_result') finished.add(block.toolUseId);

  const tools: VoiceActivityStep[] = [];
  let latestText = '';
  for (const message of turn) {
    const topLevel =
      message.parentToolUseId === undefined &&
      message.parentBlockId === undefined;
    for (const block of message.blocks) {
      if (block.type === 'tool_use') {
        const label = toolLabel(block, worktreePath);
        if (label !== null)
          tools.push({
            kind: 'tool',
            label: oneLine(label, LABEL_MAX_CHARS),
            running: !finished.has(block.toolUseId),
          });
      } else if (
        block.type === 'delegated_agent_call' ||
        block.type === 'codex_agent_call'
      ) {
        tools.push({
          kind: 'tool',
          label: 'delegate a subtask',
          running: delegationRunning(block.status),
        });
      } else if (
        block.type === 'text' &&
        topLevel &&
        message.role === 'assistant'
      ) {
        latestText = block.text;
      }
    }
  }
  const steps = tools.slice(-ACTIVITY_TOOL_STEPS);
  const said = oneLine(lastSentence(latestText), TEXT_MAX_CHARS);
  if (said.length > 0)
    steps.push({ kind: 'text', label: said, running: false });
  return steps;
}

export async function readHandoffActivity(
  port: VoiceTranscriptReads,
  target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
    readonly userMessageId: string;
  },
): Promise<VoiceActivityStep[]> {
  const pages: PersistedChatMessage[][] = [];
  let before: number | undefined;
  let transcriptRevision: number | undefined;
  for (let index = 0; index < ACTIVITY_PAGES; index += 1) {
    const page = await port.transcriptPage({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
      ...(before === undefined ? {} : { before }),
      ...(transcriptRevision === undefined ? {} : { transcriptRevision }),
    });
    transcriptRevision ??= page.transcriptRevision;
    pages.unshift(page.messages);
    if (
      page.messages.some(
        (message) =>
          message.role === 'user' && message.id === target.userMessageId,
      )
    )
      return voiceActivitySteps(pages.flat(), target.userMessageId);
    if (page.before === undefined) return [];
    if (before !== undefined && page.before >= before) return [];
    before = page.before;
  }
  return [];
}
