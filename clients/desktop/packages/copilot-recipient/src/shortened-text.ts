const COPILOT_CUT =
  /\s{0,2}(?:\.{3} ?)?\[(?:\+\d+ chars|truncated \d+ chars|…\s*\d+ characters omitted|(?:Output |Content )?truncated\b)|\s{0,2}<(?:note>Content|shell output) truncated/i;
const EVERY_COPILOT_CUT = new RegExp(COPILOT_CUT, 'gi');
const EVERY_COPILOT_RESUME =
  /\[(?:\+\d+ chars\] ?\.{3}|…\s*\d+ characters omitted\s*…\])/gi;
const COPILOT_TOO_LARGE = 'Output too large to read at once (';
const COMMAND_END = /^\n<(?:shellId|command with shellId): /;
const COPILOT_PREVIEW = /\nPreview \(first (\d+) chars\):\n/;

export const CUT_MARK = '…';

export function cutText(text: string, maxChars: number): string {
  return text.length <= maxChars
    ? text
    : `${text.slice(0, maxChars - CUT_MARK.length)}${CUT_MARK}`;
}

function withMarkAt(text: string, position: number): string {
  const start = text.slice(0, position).trimEnd();
  return start.endsWith(CUT_MARK)
    ? text
    : `${start}${CUT_MARK}${text.slice(start.length)}`;
}

function saysCut(text: string): boolean {
  return text.includes(COPILOT_TOO_LARGE) || COPILOT_CUT.test(text);
}

const withMarksAtNotes = (text: string): string =>
  text
    .replace(EVERY_COPILOT_CUT, `${CUT_MARK}$&`)
    .replace(EVERY_COPILOT_RESUME, `$&${CUT_MARK}`);

function withMarkedPreview(text: string): string | undefined {
  const header = text.includes(COPILOT_TOO_LARGE)
    ? COPILOT_PREVIEW.exec(text)
    : null;
  if (!header) return undefined;
  const start = header.index + header[0].length;
  const rest = text.slice(start);
  const limit = Number(header[1]);
  if (COMMAND_END.test(rest.slice(limit)))
    return withMarkAt(text, start + limit);
  const characters = Array.from(rest);
  if (characters.length === limit) return text;
  const byCharacters = characters.slice(0, limit).join('').length;
  const cut = [byCharacters, limit].find(
    (at) => rest[at] === '\n' || rest[at - 1] === '\n',
  );
  return cut === undefined ? text : withMarkAt(text, start + cut);
}

interface CopilotToolOutcome {
  readonly result?: {
    readonly content: string;
    readonly detailedContent?: string;
  };
  readonly error?: { readonly message: string };
}

export function copilotToolOutput({
  result,
  error,
}: CopilotToolOutcome): string {
  const shown =
    result?.detailedContent ?? result?.content ?? error?.message ?? '';
  const content = result?.content ?? '';
  const preview = withMarkedPreview(shown);
  const marked = withMarksAtNotes(preview ?? shown);
  return preview !== undefined || (shown !== content && saysCut(content))
    ? withMarkAt(marked, marked.length)
    : marked;
}
