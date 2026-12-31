export class AskUserDismissedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AskUserDismissedError';
  }
}

const ASK_USER_DISMISSAL_MESSAGES: ReadonlySet<string> = new Set([
  'ask_user_cancelled',
  'cancelled',
  'ask_user_timeout',
  'User dismissed',
]);

export function isAskUserDismissal(error: unknown): boolean {
  return (
    error instanceof AskUserDismissedError ||
    (error instanceof Error && ASK_USER_DISMISSAL_MESSAGES.has(error.message))
  );
}

export type RequestPersonAnswers = (
  questions: Array<{
    question: string;
    options: string[];
    multiSelect?: boolean;
    allowOther?: boolean;
  }>,
) => Promise<
  Array<{ selectedOptions: string[]; answeredBy?: 'person' | 'agent' }>
>;

export async function askPersonToConfirm(
  requestAnswers: RequestPersonAnswers,
  question: string,
  options: { confirm: string; decline: string },
): Promise<'confirmed' | 'declined' | 'no_person'> {
  let answers: Awaited<ReturnType<RequestPersonAnswers>>;
  try {
    answers = await requestAnswers([
      {
        question,
        options: [options.confirm, options.decline],
        multiSelect: false,
        allowOther: false,
      },
    ]);
  } catch (error) {
    return isAskUserDismissal(error) ? 'declined' : 'no_person';
  }
  const answer = answers[0];
  if (answer?.answeredBy !== 'person') return 'no_person';
  return answer.selectedOptions.includes(options.confirm)
    ? 'confirmed'
    : 'declined';
}
