import type { CanopyToolUiPort } from '../../canopy-tools/tool-server';
import type { DaemonAgentTurnWaits } from './server';

type RequestUserAnswers = NonNullable<CanopyToolUiPort['requestUserAnswers']>;

export const DAEMON_QUESTION_UNHIDDEN =
  "Saved secrets couldn't be hidden in this question, so it wasn't asked. Continue without it.";

export function shownOptionLabels(
  real: readonly string[],
  hidden: readonly string[],
): string[] {
  const used = new Set(hidden.filter((label, index) => label === real[index]));
  return hidden.map((label, index) => {
    if (label === real[index]) return label;
    let shown = label;
    for (let count = 2; used.has(shown); count += 1)
      shown = `${label} (${String(count)})`;
    used.add(shown);
    return shown;
  });
}

export function realOptions(
  picked: readonly string[],
  real: readonly string[],
  shown: readonly string[],
): string[] {
  return picked.map((label) => real[shown.indexOf(label)] ?? label);
}

function withShownOptions(
  hidden: unknown,
  real: readonly string[],
): { readonly entry: unknown; readonly options: readonly string[] } {
  const options: unknown = Reflect.get(Object(hidden), 'options');
  if (!Array.isArray(options) || options.length !== real.length)
    return { entry: hidden, options: real };
  const shown = shownOptionLabels(real, options.map(String));
  return shown.every((label, index) => label === options[index])
    ? { entry: hidden, options: shown }
    : { entry: { ...Object(hidden), options: shown }, options: shown };
}

export function questionAnswers(
  waits: Pick<DaemonAgentTurnWaits, 'openQuestion'>,
  hide: (value: unknown) => { readonly value: unknown } | undefined,
): RequestUserAnswers {
  return async (questions, options, accept) => {
    if (questions.some((question) => question.secretRequest !== undefined))
      throw new Error('A secret request is not asked on the daemon.');
    const hidden = hide(questions)?.value;
    if (!Array.isArray(hidden)) throw new Error(DAEMON_QUESTION_UNHIDDEN);
    const asked = questions.map((question, index) =>
      withShownOptions(hidden[index], question.options),
    );
    const response = await waits.openQuestion(
      {
        questions: asked.map(({ entry }) => entry),
        ...(options?.toolUseId !== undefined && {
          toolUseId: options.toolUseId,
        }),
      },
      options?.signal,
      undefined,
      accept,
    );
    if (response.kind !== 'answer') throw new Error('Dismissed.');
    return questions.map((question, index) => {
      const askedId: unknown = Reflect.get(Object(asked[index]?.entry), 'id');
      const key =
        typeof askedId === 'string' && askedId ? askedId : String(index);
      const answer: unknown = Object.prototype.hasOwnProperty.call(
        response.answers,
        key,
      )
        ? response.answers[key]
        : undefined;
      if (typeof answer !== 'object' || answer === null)
        throw new Error('Dismissed.');
      const selected: unknown = Reflect.get(answer, 'selectedOptions');
      const freeform: unknown = Reflect.get(answer, 'freeformText');
      return {
        ...(question.id ? { questionId: question.id } : {}),
        question: question.question,
        selectedOptions: realOptions(
          Array.isArray(selected) ? selected.map(String) : [],
          question.options,
          asked[index]?.options ?? [],
        ),
        ...(typeof freeform === 'string' && { freeformText: freeform }),
      };
    });
  };
}
