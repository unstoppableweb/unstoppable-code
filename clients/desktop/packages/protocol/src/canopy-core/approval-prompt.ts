export const APPROVAL_FILE_CHANGE_MAX_CHARS = 20_000;

export type ApprovalFileChange =
  | {
      kind: 'edit';
      oldText: string;
      newText: string;
      replaceAll?: boolean;
      truncated?: boolean;
    }
  | {
      kind: 'write';
      content: string;
      truncated?: boolean;
    };

export type ApprovalRequestDetails =
  | { kind: 'command'; command: string; cwd?: string; reason?: string }
  | {
      kind: 'file-write';
      path?: string;
      displayPath?: string;
      change?: ApprovalFileChange;
      reason?: string;
      itemId?: string;
    }
  | {
      kind: 'mcp';
      server: string;
      tool: string;
      paramsDisplay?: string;
      reason?: string;
      connector?: string;
      account?: string;
    }
  | { kind: 'network'; host: string; reason?: string }
  | {
      kind: 'tool';
      toolName: string;
      path?: string;
      displayPath?: string;
      inputSummary?: string;
      reason?: string;
      presentation?: 'app-action';
      facts?: { label: string; value: string }[];
    }
  | {
      kind: 'browser-upload';
      origin: string;
      topOrigin?: string;
      files: Array<{ displayPath: string; sizeBytes: number }>;
      reason?: string;
    }
  | {
      kind: 'browser-file-request';
      origin: string;
      topOrigin?: string;
      purpose?: string;
      multiple: boolean;
    }
  | {
      kind: 'agent-secret-use';
      tool: 'RunWithSecrets' | 'WriteSecretsFile';
      command?: string;
      cwd?: string;
      path?: string;
      secretNames: string[];
    };

export type ApprovalRuleTarget =
  | { kind: 'command'; pattern: string }
  | { kind: 'file-write'; path: string }
  | { kind: 'mcp'; server: string; tool?: string }
  | { kind: 'network'; host: string }
  | { kind: 'tool'; toolName: string }
  | { kind: 'browser-upload'; origin: string; path?: string };

export type ApprovalRuleScope = 'session' | 'project' | 'global';

export interface ApprovalPromptDecision {
  behavior: 'allow' | 'deny';
  scope: ApprovalRuleScope | 'once';
  target?: ApprovalRuleTarget;
  message?: string;
  stopTurn?: boolean;
  botAlwaysAllow?: true;
}

export interface SecretInputApprovalPrompt {
  kind: 'secret-input';
  bindingId: string;
  label: 'API key';
}

export interface ApprovalPromptRequest {
  secretInput?: SecretInputApprovalPrompt;
  requestId: string;
  title: string;
  description?: string;
  details: ApprovalRequestDetails;
  suggestedTarget?: ApprovalRuleTarget;
  offersBotAlwaysAllow?: true;
  subagentId?: string;
}

function boundedFileChangeText(text: string): string {
  if (text.length <= APPROVAL_FILE_CHANGE_MAX_CHARS) return text;
  let end = APPROVAL_FILE_CHANGE_MAX_CHARS;
  const before = text.charCodeAt(end - 1);
  const after = text.charCodeAt(end);
  if (
    before >= 0xd800 &&
    before <= 0xdbff &&
    after >= 0xdc00 &&
    after <= 0xdfff
  )
    end -= 1;
  return text.slice(0, end);
}

export function approvalFileChangeForClaudeTool(
  toolName: string,
  input: Record<string, unknown>,
): ApprovalFileChange | undefined {
  if (
    toolName === 'Edit' &&
    typeof input.old_string === 'string' &&
    typeof input.new_string === 'string'
  ) {
    const oldText = boundedFileChangeText(input.old_string);
    const newText = boundedFileChangeText(input.new_string);
    return {
      kind: 'edit',
      oldText,
      newText,
      ...(typeof input.replace_all === 'boolean'
        ? { replaceAll: input.replace_all }
        : {}),
      ...(oldText.length < input.old_string.length ||
      newText.length < input.new_string.length
        ? { truncated: true }
        : {}),
    };
  }
  if (toolName === 'Write' && typeof input.content === 'string') {
    const content = boundedFileChangeText(input.content);
    return {
      kind: 'write',
      content,
      ...(content.length < input.content.length ? { truncated: true } : {}),
    };
  }
  return undefined;
}
