import {
  getCanonicalAppAdvisorToolKey,
  isAppAdvisorLedgerToolKey,
  isAppAdvisorMemoryToolKey,
  type AppAdvisorLedgerToolKey,
  type AppAdvisorMemoryToolKey,
} from '@canopy/desktop-shared/lib/app-advisor-tools';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  getCanopyInjectedAliases,
  getCanonicalCanopyToolKey,
  type CanopyInjectedToolDisplayName,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import { PIPELINE_EDITOR_TOOL_REGISTRY } from '@canopy/desktop-shared/lib/pipeline-editor-tools';
import { isAskUserQuestionToolName as isSharedAskUserQuestionToolName } from '@canopy/ui-shared/components';

export const CODEX_BUILTIN_ASK_USER_TOOL_NAME = 'request_user_input';

export const ASK_USER_TOOL_ALIASES: readonly string[] = [
  ...getCanopyInjectedAliases('ask_user_question'),
  PIPELINE_EDITOR_TOOL_REGISTRY.ask_user_question.claudeToolName,
  PIPELINE_EDITOR_TOOL_REGISTRY.ask_user_question.codexToolName,
  CODEX_BUILTIN_ASK_USER_TOOL_NAME,
];

export const GET_SCRIPT_OUTPUT_TOOL_ALIASES: readonly string[] =
  getCanopyInjectedAliases('get_script_output');

export const SHOW_VISUAL_TOOL_ALIASES: readonly string[] =
  getCanopyInjectedAliases('show_visual');

const ASK_USER_ALIAS_SET = new Set(ASK_USER_TOOL_ALIASES);
const GET_SCRIPT_OUTPUT_ALIAS_SET = new Set(GET_SCRIPT_OUTPUT_TOOL_ALIASES);

export function isAskUserQuestionToolName(
  toolName: string | null | undefined,
): boolean {
  return (
    typeof toolName === 'string' &&
    (ASK_USER_ALIAS_SET.has(toolName) ||
      isSharedAskUserQuestionToolName(toolName))
  );
}

export function isGetScriptOutputToolName(
  toolName: string | null | undefined,
): boolean {
  return (
    typeof toolName === 'string' && GET_SCRIPT_OUTPUT_ALIAS_SET.has(toolName)
  );
}

function getAppAdvisorLedgerToolKey(
  toolName: string,
): AppAdvisorLedgerToolKey | AppAdvisorMemoryToolKey | null {
  const key = getCanonicalAppAdvisorToolKey(toolName);
  return key !== null &&
    (isAppAdvisorLedgerToolKey(key) || isAppAdvisorMemoryToolKey(key))
    ? key
    : null;
}

export function normalizeCanopyToolDisplayName(
  toolName: string | null | undefined,
): CanopyInjectedToolDisplayName | null {
  if (typeof toolName !== 'string' || toolName.length === 0) {
    return null;
  }
  if (toolName === CODEX_BUILTIN_ASK_USER_TOOL_NAME) {
    return CANOPY_INJECTED_TOOL_REGISTRY.ask_user_question.displayName;
  }
  if (isAskUserQuestionToolName(toolName)) {
    return CANOPY_INJECTED_TOOL_REGISTRY.ask_user_question.displayName;
  }
  const key =
    getCanonicalCanopyToolKey(toolName) ?? getAppAdvisorLedgerToolKey(toolName);
  if (!key) {
    return null;
  }
  return CANOPY_INJECTED_TOOL_REGISTRY[key].displayName;
}

export { CANOPY_INJECTED_TOOL_REGISTRY };
