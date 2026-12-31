import {
  AGENT_SECRET_REDACTION_MIN_LENGTH,
  agentSecretRedactionPlaceholder,
  agentSecretValueForms,
} from '@canopy/protocol/agent-secrets';
import { isRecord } from '../../type-guards';

type SecretGroups = ReadonlyArray<Readonly<Record<string, string>>>;

interface SecretForm {
  readonly form: string;
  readonly shown: string;
  readonly rewritten: boolean;
}

export const CUT_TEXT_MARK = '\u2026';
const SHORTEST_PART = 4;

export function webSearchTextForCard(query: string): string {
  return query
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/["“”]/gu, "'")
    .replace(/\s+/gu, ' ')
    .trim();
}

function formsOf(groups: SecretGroups): SecretForm[] {
  return groups.flatMap((group) =>
    Object.entries(group).flatMap(([name, value]) => {
      const shown = agentSecretRedactionPlaceholder(name);
      const searched = webSearchTextForCard(value);
      const rewritten =
        searched !== value &&
        searched.length >= AGENT_SECRET_REDACTION_MIN_LENGTH;
      return [
        ...agentSecretValueForms(value).map((form) => ({
          form,
          shown,
          rewritten: false,
        })),
        ...(rewritten ? [{ form: searched, shown, rewritten }] : []),
      ];
    }),
  );
}

function withoutCutValue(text: string, forms: readonly SecretForm[]): string {
  let first = text.length;
  let placeholder = '';
  for (const { form, shown } of forms) {
    const start = form.slice(0, SHORTEST_PART);
    let at = text.indexOf(start);
    while (at !== -1 && at < first) {
      const part = text.slice(at);
      if (part.length < form.length && form.startsWith(part)) {
        first = at;
        placeholder = shown;
      }
      at = text.indexOf(start, at + 1);
    }
  }
  return `${text.slice(0, first)}${placeholder}`;
}

function withoutResumedValue(
  text: string,
  forms: readonly SecretForm[],
): string {
  const indent = text.length - text.trimStart().length;
  let start = 0;
  let end = 0;
  let placeholder = '';
  for (const { form, shown } of forms)
    for (const from of new Set([0, indent])) {
      let length = Math.min(form.length - 1, text.length - from);
      while (length >= SHORTEST_PART && from + length > end) {
        if (text.startsWith(form.slice(-length), from)) {
          start = from;
          end = from + length;
          placeholder = shown;
        }
        length -= 1;
      }
    }
  return `${text.slice(0, start)}${placeholder}${text.slice(end)}`;
}

function withoutValues(text: string, forms: readonly SecretForm[]): string {
  let shownText = text;
  for (const { form, shown, rewritten } of forms)
    if (rewritten) shownText = shownText.split(form).join(shown);
  return shownText.includes(CUT_TEXT_MARK)
    ? shownText
        .split(CUT_TEXT_MARK)
        .map((part, index, parts) => {
          const resumed = index > 0 ? withoutResumedValue(part, forms) : part;
          return index < parts.length - 1
            ? withoutCutValue(resumed, forms)
            : resumed;
        })
        .join(CUT_TEXT_MARK)
    : shownText;
}

function mapTexts(
  value: unknown,
  change: (text: string, endsInCut: boolean) => string,
  endsInCut = false,
): unknown {
  if (typeof value === 'string') return change(value, endsInCut);
  if (Array.isArray(value)) {
    const items = value.map((item: unknown) => mapTexts(item, change));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (!isRecord(value)) return value;
  const cut = value.truncated === true;
  const entries = Object.entries(value).map(
    ([key, item]) => [key, mapTexts(item, change, cut)] as const,
  );
  return entries.some(([key, item]) => item !== value[key])
    ? Object.fromEntries(entries)
    : value;
}

export function hideCutSecretText(
  value: unknown,
  groups: SecretGroups,
): unknown {
  if (groups.length === 0) return value;
  const forms = formsOf(groups);
  return mapTexts(value, (text, endsInCut) => {
    const shown = withoutValues(text, forms);
    return endsInCut ? withoutCutValue(shown, forms) : shown;
  });
}
