import type {
  McpQuestion,
  McpQuestionAnswer,
} from '@canopy/desktop-shared/types';

export const CLAUDE_MOD_HOT_RELOAD_ACCEPT = 'Turn them on';

export {
  bumpClaudeModConsentEpoch,
  currentClaudeModConsentEpoch,
} from '@canopy/desktop-shared/node/claude/claude-mod-consent-epoch';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isClaudeModHotReloadQuestion(
  toolName: string,
  input: Record<string, unknown>,
  toolUseID: string | undefined,
): boolean {
  return (
    toolName === 'AskUserQuestion' &&
    toolUseID?.startsWith('confirm_') === true &&
    isRecord(input.metadata) &&
    input.metadata.source === 'mod_hot_reload'
  );
}

export function claudeModHotReloadQuestions(
  input: Record<string, unknown>,
): McpQuestion[] {
  const questions = Array.isArray(input.questions) ? input.questions : [];
  return questions.flatMap((question): McpQuestion[] => {
    if (!isRecord(question) || typeof question.question !== 'string') {
      return [];
    }
    const options = (Array.isArray(question.options) ? question.options : [])
      .filter(isRecord)
      .filter((option) => typeof option.label === 'string');
    const descriptions = options.map((option) =>
      typeof option.description === 'string' ? option.description : '',
    );
    return [
      {
        question: question.question,
        ...(typeof question.header === 'string'
          ? { header: question.header }
          : {}),
        options: options.map((option) => String(option.label)),
        ...(descriptions.some(Boolean)
          ? { optionDescriptions: descriptions }
          : {}),
        multiSelect: question.multiSelect === true,
        allowOther: false,
      },
    ];
  });
}

export function withClaudeModHotReloadAnswers(
  input: Record<string, unknown>,
  answers: readonly McpQuestionAnswer[],
): Record<string, unknown> {
  return {
    ...input,
    answers: Object.fromEntries(
      answers.map((answer) => [
        answer.question,
        answer.selectedOptions.join(', '),
      ]),
    ),
  };
}
