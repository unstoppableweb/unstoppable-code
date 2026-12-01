import { Buffer } from 'node:buffer';
import type { Question } from '@canopy/protocol/portable-tasks';
import { TOOL_RESULT_MAX_BYTES } from '../../tool-errors';

const QUESTION_JSON_MAX_BYTES = 16 * 1024;
const QUESTION_TEXT_MAX_CHARACTERS = 8000;

function resultFits(
  structuredContent: Record<string, unknown>,
  text: string,
): boolean {
  const result = {
    content: [{ type: 'text', text: text.slice(0, 8192) }],
    structuredContent,
    isError: false,
  };
  return (
    Buffer.byteLength(JSON.stringify(result) ?? '', 'utf8') <=
    TOOL_RESULT_MAX_BYTES
  );
}

/** Truncate display text by Unicode code point and make the loss visible. */
export function truncateReadText(
  value: string,
  maxCharacters: number,
  forceTruncation = false,
): string {
  if (!forceTruncation && value.length <= maxCharacters) return value;
  const prefixLength = Math.max(0, maxCharacters - 1);
  let result = '';
  let length = 0;
  for (const character of value) {
    if (length + character.length > prefixLength) break;
    result += character;
    length += character.length;
  }
  return `${result}…`;
}

/** Bound one question's encoded JSON while preserving every option index. */
export function boundQuestionForRead(question: Question): Question {
  const textLengths = [
    question.prompt.length,
    ...question.options.map((option) => option.label.length),
  ];
  let low = 1;
  let high = Math.min(QUESTION_TEXT_MAX_CHARACTERS, Math.max(...textLengths));
  let best = questionAtLimit(question, low);

  while (low <= high) {
    const limit = Math.floor((low + high) / 2);
    const candidate = questionAtLimit(question, limit);
    const encodedBytes = Buffer.byteLength(
      JSON.stringify(candidate) ?? '',
      'utf8',
    );
    if (encodedBytes <= QUESTION_JSON_MAX_BYTES) {
      best = candidate;
      low = limit + 1;
    } else {
      high = limit - 1;
    }
  }

  return best;
}

function questionAtLimit(question: Question, limit: number): Question {
  return {
    ...question,
    prompt: truncateReadText(question.prompt, limit),
    options: question.options.map((option) => ({
      ...option,
      label: truncateReadText(option.label, limit),
    })),
  };
}

/** Fit chat queue previews to the complete serialized success envelope. */
export function fitPreviewQueue<T extends { preview: string }>(
  resultWithoutQueue: Record<string, unknown>,
  queue: readonly T[],
  text: string,
): T[] | null {
  const fits = (candidate: T[]): boolean =>
    resultFits({ ...resultWithoutQueue, queue: candidate }, text);

  if (fits([...queue])) return [...queue];

  let low = 1;
  let high = Math.max(1, ...queue.map((item) => item.preview.length));
  let best = queue.map(
    (item): T => ({
      ...item,
      preview: truncateReadText(item.preview, 1),
    }),
  );
  if (!fits(best)) return null;

  while (low <= high) {
    const limit = Math.floor((low + high) / 2);
    const candidate = queue.map(
      (item): T => ({
        ...item,
        preview: truncateReadText(item.preview, limit),
      }),
    );
    if (fits(candidate)) {
      best = candidate;
      low = limit + 1;
    } else {
      high = limit - 1;
    }
  }

  return best;
}

export function fitReadPage<T>(
  items: readonly T[],
  buildResult: (candidate: T[]) => {
    structuredContent: Record<string, unknown>;
    text: string;
  },
): { items: T[]; hasMore: boolean } | null {
  for (let count = items.length; count > 0; count -= 1) {
    const candidate = items.slice(0, count);
    const result = buildResult(candidate);
    if (resultFits(result.structuredContent, result.text)) {
      return { items: candidate, hasMore: count < items.length };
    }
  }

  if (items.length > 0) return null;
  const emptyResult = buildResult([]);
  return !resultFits(emptyResult.structuredContent, emptyResult.text)
    ? null
    : { items: [], hasMore: false };
}
