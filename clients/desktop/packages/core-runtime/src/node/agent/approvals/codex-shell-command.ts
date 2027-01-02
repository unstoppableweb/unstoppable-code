const CODEX_SHELL_COMMAND =
  /^\/(?:usr\/)?bin\/(?:bash|sh|zsh) -l?c ([A-Za-z0-9_./][A-Za-z0-9_./:@+-]*|(?:'[^']*'|"(?:[^"\\$`]|\\["\\$`])*")+)$/;
const QUOTED_PART = /'([^']*)'|"((?:[^"\\$`]|\\["\\$`])*)"/g;
const CONTROL_CHARACTER = /[^\P{Cc}\t\n]/u;
const HIDDEN_EXPANSION = /^\$(?:[=~^+[]|\{[\s|(])/;
const BRACE_WORD = /^\{[^\s{}'"\\$`();&|<>]*\}/;

function hidesCommandInSubscript(literalWord: string): boolean {
  const subscript = literalWord.search(/[\w\P{ASCII}]\[/u);
  return subscript >= 0 && /[$<>]\(|\$\{|`/.test(literalWord.slice(subscript));
}

function isBraceArgument(text: string): boolean {
  const word = BRACE_WORD.exec(text)?.[0];
  return (
    word !== undefined &&
    (word === '{}' || word.includes(',') || word.includes('..'))
  );
}

function shellMayRunMoreThanItShows(command: string): boolean {
  if (CONTROL_CHARACTER.test(command)) return true;
  let quote = '';
  let openParameters = 0;
  let startsWord = true;
  let startsCommand = true;
  let literalWord = '';
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    const next = command[index + 1] ?? '';
    if (quote === "'") {
      if (char === "'") quote = '';
      else literalWord += char;
      continue;
    }
    if (char === '\\') {
      if (next === '' || openParameters > 0) return true;
      literalWord += next;
      index += 1;
      startsWord = startsCommand = false;
      continue;
    }
    if (char === '$') {
      if (HIDDEN_EXPANSION.test(command.slice(index, index + 3))) return true;
      if (quote === '' && next === "'") return true;
      if (next === '{') {
        openParameters += 1;
        index += 1;
      }
      startsWord = startsCommand = false;
      continue;
    }
    if (openParameters > 0) {
      if (/['"{]/.test(char) || (quote === '' && char === '(')) return true;
      if (char === '}') openParameters -= 1;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = '';
      else literalWord += char;
      continue;
    }
    if (char === '#' && startsWord) {
      const newline = command.indexOf('\n', index);
      const comment = command.slice(
        index,
        newline < 0 ? command.length : newline,
      );
      if (/[$`]/.test(comment)) return true;
      if (newline >= 0 && /['"\\]/.test(comment)) return true;
      index += comment.length - 1;
      continue;
    }
    if (char === '(' || char === ')' || (char === '&' && next === '!'))
      return true;
    if (startsCommand && (char === '{' || char === '}')) return true;
    if (startsWord && char === '{' && !isBraceArgument(command.slice(index)))
      return true;
    if (/[ \t\n;&|<>]/.test(char)) {
      if (hidesCommandInSubscript(literalWord)) return true;
      literalWord = '';
      startsWord = true;
      if (/[\n;&|]/.test(char)) startsCommand = true;
      continue;
    }
    startsWord = startsCommand = false;
    if (char === "'" || char === '"') quote = char;
    else literalWord += char;
  }
  return (
    quote !== '' || openParameters > 0 || hidesCommandInSubscript(literalWord)
  );
}

export function commandInCodexShellOrAsSent(
  command: string,
  cwd: string | undefined,
): string {
  const quoted = cwd?.startsWith('/')
    ? CODEX_SHELL_COMMAND.exec(command)?.[1]
    : undefined;
  if (quoted === undefined) return command;
  const inner = quoted.replace(
    QUOTED_PART,
    (_part, single: string | undefined, double: string | undefined) =>
      single ?? (double ?? '').replace(/\\(.)/g, '$1'),
  );
  return inner.trim() === '' || shellMayRunMoreThanItShows(inner)
    ? command
    : inner;
}
