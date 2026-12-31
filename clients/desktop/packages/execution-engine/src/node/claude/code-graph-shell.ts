export type ShellWordPart =
  | { kind: 'text'; value: string; quoted: boolean }
  | { kind: 'variable'; name: string; quoted: boolean }
  | { kind: 'substitution'; body: string };

export interface ShellWord {
  parts: ShellWordPart[];
  redirect: 'input' | 'output' | undefined;
}

export interface ShellSegment {
  words: ShellWord[];
  text: string;
  pipedInput: boolean;
  opensSubshell: number;
  closesSubshell: number;
}

const VARIABLE_PATTERN =
  /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})/;
const REDIRECT_PATTERN = /^(?:&>>?|<<<|<<-?|>>|>\||<>|>&|<&|>|<)/;

function closingParenthesis(source: string, start: number): number {
  let depth = 1;
  let quote: string | undefined;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (character === '\\' && quote !== "'") {
      index += 1;
    } else if (quote !== undefined) {
      if (character === quote) quote = undefined;
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (character === '(') {
      depth += 1;
    } else if (character === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return source.length;
}

export function parseShell(source: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  const pendingHeredocs: { delimiter: string; dedent: boolean }[] = [];
  let words: ShellWord[] = [];
  let parts: ShellWordPart[] = [];
  let quote: "'" | '"' | undefined;
  let redirect: ShellWord['redirect'];
  let heredoc: { dedent: boolean } | undefined;
  let segmentStart = 0;
  let pipedInput = false;
  let opensSubshell = 0;
  let index = 0;

  const addText = (value: string): void => {
    const quoted = quote !== undefined;
    const last = parts[parts.length - 1];
    if (last?.kind === 'text' && last.quoted === quoted) last.value += value;
    else parts.push({ kind: 'text', value, quoted });
  };
  const endWord = (): void => {
    if (parts.length === 0) return;
    if (heredoc !== undefined) {
      pendingHeredocs.push({
        delimiter: parts
          .map((part) => (part.kind === 'text' ? part.value : ''))
          .join(''),
        dedent: heredoc.dedent,
      });
      heredoc = undefined;
    }
    words.push({ parts, redirect });
    parts = [];
    redirect = undefined;
  };
  const endSegment = (
    end: number,
    next: number,
    pipes = false,
    closesSubshell = 0,
  ): void => {
    endWord();
    if (words.length > 0 || opensSubshell > 0 || closesSubshell > 0) {
      segments.push({
        words,
        text: source.slice(segmentStart, end).trim(),
        pipedInput,
        opensSubshell,
        closesSubshell,
      });
      opensSubshell = 0;
      pipedInput = pipes;
    } else if (pipes) {
      pipedInput = true;
    }
    words = [];
    segmentStart = next;
    index = next;
  };

  while (index < source.length) {
    const character = source.charAt(index);
    if (quote === "'") {
      if (character === "'") quote = undefined;
      else addText(character);
      index += 1;
      continue;
    }
    if (character === '\\') {
      const next = source.charAt(index + 1);
      if (next !== '\n') {
        parts.push({
          kind: 'text',
          value: quote === '"' && !/["\\$`]/.test(next) ? `\\${next}` : next,
          quoted: true,
        });
      }
      index += 2;
      continue;
    }
    if (character === '$' && source[index + 1] === '(') {
      const end = closingParenthesis(source, index + 2);
      parts.push({ kind: 'substitution', body: source.slice(index + 2, end) });
      index = end + 1;
      continue;
    }
    if (character === '`') {
      const found = source.indexOf('`', index + 1);
      const end = found === -1 ? source.length : found;
      parts.push({ kind: 'substitution', body: source.slice(index + 1, end) });
      index = end + 1;
      continue;
    }
    if (character === '$') {
      const variable = VARIABLE_PATTERN.exec(source.slice(index, index + 200));
      const name = variable?.[1] ?? variable?.[2];
      if (variable && name !== undefined) {
        parts.push({ kind: 'variable', name, quoted: quote !== undefined });
        index += variable[0].length;
        continue;
      }
      if (/[{0-9@*#?!$]/.test(source.charAt(index + 1))) {
        const braceEnd =
          source[index + 1] === '{' ? source.indexOf('}', index) : index + 1;
        parts.push({ kind: 'variable', name: '', quoted: quote !== undefined });
        index = (braceEnd === -1 ? source.length : braceEnd) + 1;
        continue;
      }
    }
    if (quote === '"') {
      if (character === '"') quote = undefined;
      else addText(character);
      index += 1;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      addText('');
      index += 1;
      continue;
    }
    if (character === '#' && parts.length === 0) {
      const lineEnd = source.indexOf('\n', index);
      endSegment(index, lineEnd === -1 ? source.length : lineEnd);
      continue;
    }
    if (character === '\n' || character === '\r') {
      endSegment(index, index + 1);
      for (const { delimiter, dedent } of pendingHeredocs.splice(0)) {
        while (index < source.length) {
          const found = source.indexOf('\n', index);
          const lineEnd = found === -1 ? source.length : found;
          const line = source.slice(index, lineEnd);
          index = lineEnd + 1;
          if ((dedent ? line.replace(/^\t+/, '') : line) === delimiter) break;
        }
        segmentStart = index;
      }
      continue;
    }
    if (character === '&' && source[index + 1] !== '>') {
      endSegment(index, index + (source[index + 1] === '&' ? 2 : 1));
      continue;
    }
    if (character === '|') {
      const either = source[index + 1] === '|';
      const both = source[index + 1] === '&';
      endSegment(index, index + (either || both ? 2 : 1), !either);
      continue;
    }
    if (character === ';') {
      endSegment(index, index + 1);
      continue;
    }
    if ((character === '<' || character === '>') && source[index + 1] === '(') {
      const end = closingParenthesis(source, index + 2);
      parts.push({ kind: 'substitution', body: source.slice(index + 2, end) });
      index = end + 1;
      continue;
    }
    if (character === '<' || character === '>' || character === '&') {
      const operator =
        REDIRECT_PATTERN.exec(source.slice(index, index + 3))?.[0] ?? character;
      const only = parts.length === 1 ? parts[0] : undefined;
      if (only?.kind === 'text' && !only.quoted && /^\d+$/.test(only.value))
        parts = [];
      endWord();
      redirect = operator.startsWith('<') ? 'input' : 'output';
      if (operator === '<<' || operator === '<<-')
        heredoc = { dedent: operator === '<<-' };
      index += operator.length;
      continue;
    }
    if (character === '(') {
      endSegment(index, index + 1, pipedInput);
      opensSubshell += 1;
      continue;
    }
    if (character === ')') {
      endSegment(index, index + 1, false, 1);
      continue;
    }
    if (/\s/.test(character)) {
      endWord();
      index += 1;
      continue;
    }
    addText(character);
    index += 1;
  }
  endSegment(source.length, source.length);
  return segments;
}
