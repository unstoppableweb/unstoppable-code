import {
  CREDENTIAL_HEADER_NAMES,
  SECRET_ASSIGNMENT_KEYS_SOURCE,
  findSecretSpans,
} from './secret-redaction';

/**
 * CAN-9816: the screen for a Bot's wake check command (a routine's If
 * Command), browser-safe so every host shares it. The proposal and its
 * accept refuse what it refuses.
 *
 * Rule K: the secret check is a best-effort hint that asks the Bot to read
 * credentials from the environment. Its contract is the named credential
 * forms the golden table refuses and the forms it allows; a literal
 * credential in any other form passes, so false negatives are expected.
 * The guarantee is elsewhere: the person sees the exact command on the
 * card and only their Apply writes it. The invisible-character check
 * (rule D) is the one firm rule: it keeps what the person reads equal to
 * what runs.
 *
 * Rule E: a refusal is a verdict only, never any of the command's text.
 */
export type WakeCheckScreen =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      /** `secret` wins when the command has both. */
      readonly reason: 'secret' | 'invisible';
    };

/**
 * Rule D: characters that change what the person reads but not what the
 * shell runs: format characters (bidirectional controls, zero-width
 * characters), line and paragraph separators, and control characters other
 * than tab and line breaks.
 */
const INVISIBLE = /(?![\t\n\r])[\p{Cf}\p{Zl}\p{Zp}\p{Cc}]/gu;

/** Headers whose value may start with an auth scheme word. */
const SCHEME_HEADERS: readonly string[] = [
  'authorization',
  'proxy-authorization',
];
const SCHEME_WORD = /^(?:Bearer|Basic)$/i;

/**
 * One character of a shell word as bash builds it: a literal UTF-16 code
 * unit, exactly one `$NAME` / `${NAME}` expansion (`env`), or any other
 * expansion as written (`other`: a command substitution, a backtick, a
 * positional or special parameter, `${…}` with an operator).
 */
type WordAtom =
  | { readonly literal: string }
  | { readonly env: string }
  | { readonly other: string };

/** A shell word: its atoms, adjacent quoted and unquoted segments joined. */
type ShellWord = readonly WordAtom[];

/** Text inside a word that the shell runs as code, screened on its own. */
interface NestedCode {
  readonly code: string;
  /** Data that may be code (a quoted word, a comment): no syntax errors. */
  readonly lenient: boolean;
}

/**
 * Rule G: one simple command as bash runs it. `words` is its argument list
 * (leading `NAME=value` assignments first), redirections and their target
 * words already removed.
 */
interface SimpleCommand {
  readonly words: ShellWord[];
  /** A `<<` / `<<-` heredoc: its body is not read. */
  heredoc: boolean;
}

interface Tokenized {
  /** Simple commands, split at `;`, `&`, `|`, parentheses and newlines. */
  readonly commands: readonly SimpleCommand[];
  readonly nested: readonly NestedCode[];
}

const BLANKS = new Set([' ', '\t', '\r']);
const BREAKS = new Set([';', '&', '|', '(', ')', '\n']);
/** A redirection's file descriptor word: `2>`, `{fd}>`, unquoted. */
const FD_WORD = /(?:^|[\s;&|()<>])([0-9]+|\{[A-Za-z_][A-Za-z0-9_]*\})$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NAME_HEAD = /[A-Za-z_]/;
const NAME_CHAR = /[A-Za-z0-9_]/;
const SPECIAL_PARAMETER = /[0-9@*#?$!-]/;
/** Deeper nesting than any real wake check: refused, not followed. */
const MAX_NESTING = 8;

/**
 * Where the construct opened before `from` closes: the index of `close` at
 * depth zero, skipping quoted text and escapes; -1 when it never closes.
 */
function closingIndex(
  text: string,
  from: number,
  open: string,
  close: string,
): number {
  let depth = 1;
  for (let index = from; index < text.length; index += 1) {
    const character = text[index];
    if (character === '\\') index += 1;
    else if (character === "'") {
      index = text.indexOf("'", index + 1);
      if (index === -1) return -1;
    } else if (character === '"') {
      index += 1;
      while (index < text.length && text[index] !== '"')
        index += text[index] === '\\' ? 2 : 1;
      if (index >= text.length) return -1;
    } else if (character === open) depth += 1;
    else if (character === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

const ANSI_C_ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '?': '?',
};

/**
 * The value of an ANSI-C quoted string (`$'…'`) whose text starts at
 * `from`, with bash's escapes, and the index of its closing quote; null
 * when it never closes.
 */
function ansiCString(
  text: string,
  from: number,
): { value: string; end: number } | null {
  let value = '';
  let index = from;
  while (index < text.length && text[index] !== "'") {
    const character = text[index];
    if (character !== '\\' || index + 1 >= text.length) {
      value += character;
      index += 1;
      continue;
    }
    const escape = text[index + 1];
    const simple = ANSI_C_ESCAPES[escape];
    const numeric =
      /^[0-7]{1,3}/.exec(text.slice(index + 1)) ??
      (escape === 'x'
        ? /^x([0-9A-Fa-f]{1,2})/.exec(text.slice(index + 1))
        : escape === 'u'
          ? /^u([0-9A-Fa-f]{1,4})/.exec(text.slice(index + 1))
          : escape === 'U'
            ? /^U([0-9A-Fa-f]{1,8})/.exec(text.slice(index + 1))
            : null);
    if (simple !== undefined) {
      value += simple;
      index += 2;
    } else if (numeric !== null) {
      const code = Number.parseInt(
        numeric[1] ?? numeric[0],
        numeric[1] === undefined ? 8 : 16,
      );
      // A code point Unicode doesn't have stays as written: still literal.
      value +=
        code <= 0x10ffff ? String.fromCodePoint(code) : `\\${numeric[0]}`;
      index += 1 + numeric[0].length;
    } else if (escape === 'c' && index + 2 < text.length) {
      value += String.fromCharCode(text.charCodeAt(index + 2) % 32);
      index += 3;
    } else {
      value += `\\${escape}`;
      index += 2;
    }
  }
  return index < text.length ? { value, end: index } : null;
}

/**
 * Rule S⁗: split `text` into words the way bash builds them: single,
 * double, ANSI-C (`$'…'`) and locale (`$"…"`) quoting, backslash escapes,
 * and adjacent segments joined into one word. Null when it can't be read
 * (an unterminated quote or substitution); `lenient` (text that is data
 * which may be code) closes those at the end instead.
 */
function tokenize(text: string, lenient: boolean): Tokenized | null {
  const commands: SimpleCommand[] = [{ words: [], heredoc: false }];
  const nested: NestedCode[] = [];
  let word: WordAtom[] | null = null;
  /** Rule G: the next word is a redirection target, not an argument. */
  let target = false;
  const current = (): SimpleCommand | undefined =>
    commands[commands.length - 1];
  const add = (atom: WordAtom): void => {
    word = word ?? [];
    word.push(atom);
  };
  const addLiteral = (value: string): void => {
    for (const character of value.split('')) add({ literal: character });
  };
  const endWord = (): void => {
    if (word !== null && !target) current()?.words.push(word);
    if (word !== null) target = false;
    word = null;
  };
  /**
   * Rule G: a redirection operator at `index` (its `<`, `>` or `&>`); the
   * index after the operator. Its file descriptor word and its target word
   * never reach the argument list. Null when a target is missing.
   */
  const redirection = (index: number): number | null => {
    const fd = FD_WORD.exec(text.slice(0, index));
    if (
      word !== null &&
      !target &&
      fd !== null &&
      shapeOf(word) === fd[1] &&
      !word.some((atom) => !('literal' in atom))
    )
      word = null;
    else endWord();
    // Two operators in a row: the first has no target.
    if (target) return null;
    const operator =
      /^(?:&>>|&>|<<<|<<-|<<|<>|<&|>>|>\||>&|<|>)/.exec(
        text.slice(index),
      )?.[0] ??
      text[index] ??
      '';
    if (operator === '<<' || operator === '<<-') {
      const command = current();
      if (command !== undefined) command.heredoc = true;
    }
    target = true;
    return index + operator.length;
  };
  /** A `$…` expansion at `index` (the `$`); the index after it, or -1. */
  const expansion = (index: number): number => {
    const next = text[index + 1] ?? '';
    if (next === '(') {
      const end = closingIndex(text, index + 2, '(', ')');
      if (end === -1 && !lenient) return -1;
      const stop = end === -1 ? text.length : end + 1;
      nested.push({ code: text.slice(index + 2, stop - 1), lenient });
      add({ other: text.slice(index, stop) });
      return stop;
    }
    if (next === '{') {
      const end = closingIndex(text, index + 2, '{', '}');
      if (end === -1 && !lenient) return -1;
      const stop = end === -1 ? text.length : end + 1;
      const inner = text.slice(index + 2, stop - 1);
      if (NAME.test(inner)) add({ env: inner });
      else {
        nested.push({ code: inner, lenient: true });
        add({ other: text.slice(index, stop) });
      }
      return stop;
    }
    if (NAME_HEAD.test(next)) {
      let stop = index + 2;
      while (stop < text.length && NAME_CHAR.test(text[stop] ?? '')) stop += 1;
      add({ env: text.slice(index + 1, stop) });
      return stop;
    }
    if (next !== '' && SPECIAL_PARAMETER.test(next)) {
      add({ other: text.slice(index, index + 2) });
      return index + 2;
    }
    add({ literal: '$' });
    return index + 1;
  };
  /** A backtick substitution at `index`; the index after it, or -1. */
  const backtick = (index: number): number => {
    let end = index + 1;
    while (end < text.length && text[end] !== '`')
      end += text[end] === '\\' ? 2 : 1;
    if (end >= text.length && !lenient) return -1;
    const stop = Math.min(end + 1, text.length);
    nested.push({ code: text.slice(index + 1, end), lenient });
    add({ other: text.slice(index, stop) });
    return stop;
  };
  /** A double-quoted string whose text starts at `index`; the index after it, or -1. */
  const doubleQuoted = (from: number): number => {
    let index = from;
    word = word ?? [];
    while (index < text.length && text[index] !== '"') {
      const character = text[index] ?? '';
      if (character === '\\' && index + 1 < text.length) {
        const escaped = text[index + 1] ?? '';
        if (escaped === '\n') index += 2;
        else if ('$`"\\'.includes(escaped)) {
          add({ literal: escaped });
          index += 2;
        } else {
          add({ literal: '\\' });
          index += 1;
        }
      } else if (character === '$') {
        index = expansion(index);
        if (index === -1) return -1;
      } else if (character === '`') {
        index = backtick(index);
        if (index === -1) return -1;
      } else {
        add({ literal: character });
        index += 1;
      }
    }
    if (index >= text.length) return lenient ? text.length : -1;
    return index + 1;
  };

  let index = 0;
  while (index < text.length) {
    const character = text[index] ?? '';
    if (BLANKS.has(character)) {
      endWord();
      index += 1;
    } else if (
      (character === '<' || character === '>') &&
      text[index + 1] === '('
    ) {
      // Process substitution: a word whose text runs as code.
      const end = closingIndex(text, index + 2, '(', ')');
      if (end === -1 && !lenient) return null;
      const stop = end === -1 ? text.length : end + 1;
      nested.push({ code: text.slice(index + 2, stop - 1), lenient });
      add({ other: text.slice(index, stop) });
      index = stop;
    } else if (
      character === '<' ||
      character === '>' ||
      (character === '&' && text[index + 1] === '>')
    ) {
      const next = redirection(index);
      if (next === null) {
        if (!lenient) return null;
        target = false;
        index += 1;
      } else index = next;
    } else if (BREAKS.has(character)) {
      endWord();
      if (target) {
        if (!lenient) return null;
        target = false;
      }
      const command = current();
      if (
        command !== undefined &&
        (command.words.length > 0 || command.heredoc)
      )
        commands.push({ words: [], heredoc: false });
      index += 1;
    } else if (character === '#' && word === null) {
      // A comment: not run, but shown, so its text is screened as well.
      const newline = text.indexOf('\n', index);
      const stop = newline === -1 ? text.length : newline;
      nested.push({ code: text.slice(index + 1, stop), lenient: true });
      index = stop;
    } else if (character === '\\') {
      const escaped = text[index + 1];
      if (escaped === undefined) {
        add({ literal: '\\' });
        index += 1;
      } else {
        if (escaped !== '\n') add({ literal: escaped });
        index += 2;
      }
    } else if (character === "'") {
      const end = text.indexOf("'", index + 1);
      if (end === -1 && !lenient) return null;
      const stop = end === -1 ? text.length : end;
      word = word ?? [];
      addLiteral(text.slice(index + 1, stop));
      index = stop + 1;
    } else if (character === '"') {
      index = doubleQuoted(index + 1);
      if (index === -1) return null;
    } else if (character === '$' && text[index + 1] === "'") {
      const quoted = ansiCString(text, index + 2);
      if (quoted === null && !lenient) return null;
      word = word ?? [];
      addLiteral(quoted?.value ?? text.slice(index + 2));
      index = quoted === null ? text.length : quoted.end + 1;
    } else if (character === '$' && text[index + 1] === '"') {
      index = doubleQuoted(index + 2);
      if (index === -1) return null;
    } else if (character === '$') {
      index = expansion(index);
      if (index === -1) return null;
    } else if (character === '`') {
      index = backtick(index);
      if (index === -1) return null;
    } else {
      add({ literal: character });
      index += 1;
    }
  }
  endWord();
  if (target && !lenient) return null;
  return { commands, nested };
}

/** The word with each expansion as one NUL, so its indexes are atom indexes. */
function shapeOf(word: ShellWord): string {
  return word.map((atom) => ('literal' in atom ? atom.literal : '\0')).join('');
}

/** The word as text: `${NAME}` for an env expansion, others as written. */
function textOf(word: ShellWord, hidden: ReadonlySet<number>): string {
  return word
    .map((atom, index) =>
      hidden.has(index)
        ? ' '
        : 'literal' in atom
          ? atom.literal
          : 'env' in atom
            ? `\${${atom.env}}`
            : atom.other,
    )
    .join('');
}

function isBlankAtom(atom: WordAtom | undefined): boolean {
  return atom !== undefined && 'literal' in atom && BLANKS.has(atom.literal);
}

function trimAtoms(word: ShellWord): ShellWord {
  let start = 0;
  let end = word.length;
  while (start < end && isBlankAtom(word[start])) start += 1;
  while (end > start && isBlankAtom(word[end - 1])) end -= 1;
  return word.slice(start, end);
}

/** Rule S⁗: the one value a credential slot may hold. */
function isSingleEnv(value: ShellWord): boolean {
  const trimmed = trimAtoms(value);
  const only = trimmed[0];
  return trimmed.length === 1 && only !== undefined && 'env' in only;
}

/** A header's credential part: after `Bearer ` / `Basic ` for a scheme header. */
function credentialPart(name: string, value: ShellWord): ShellWord {
  const trimmed = trimAtoms(value);
  if (!SCHEME_HEADERS.includes(name.toLowerCase())) return trimmed;
  const scheme = /^(?:Bearer|Basic)[ \t]+/i.exec(shapeOf(trimmed));
  return scheme === null ? trimmed : trimmed.slice(scheme[0].length);
}

const CREDENTIAL_NAME = `[A-Za-z0-9_-]*(?:${SECRET_ASSIGNMENT_KEYS_SOURCE}|${CREDENTIAL_HEADER_NAMES.join('|')})[A-Za-z0-9_-]*`;
/**
 * A credential name and its separator inside a word: `NAME=`, `name:`,
 * `--password=`, `Authorization:`, also inside a longer name such as
 * `DB_PASSWORD`.
 */
const CREDENTIAL_SLOT = new RegExp(
  `(?<![A-Za-z0-9_-])(${CREDENTIAL_NAME})[ \\t]*[=:]`,
  'gi',
);
/** A flag whose next word is a credential: `--password`, `--api-key`. */
const CREDENTIAL_FLAG = new RegExp(`^-{1,2}${CREDENTIAL_NAME}$`, 'i');

/**
 * How a credential option's value is checked: `userPassword` splits at the
 * first colon and checks the half after it (`user:password`,
 * `cert:password`); `password` checks the whole value.
 */
type CredentialKind = 'userPassword' | 'password';

/**
 * Rule H: a program's short options. `takesValue` lists the letters that
 * take a value (the rest of the word, or the next word when the rest is
 * empty); any other letter is read as a flag without one. `credentials` is
 * every short option the hint checks for that program (rule K: a hint, not
 * a complete list).
 */
interface ShortOptions {
  readonly takesValue: string;
  readonly credentials: Readonly<Record<string, CredentialKind>>;
}

const MYSQL_OPTIONS: ShortOptions = {
  takesValue: 'DehPSu',
  credentials: { p: 'password' },
};
/** Any program not listed: `-u` takes `user:password`. */
const DEFAULT_OPTIONS: ShortOptions = {
  takesValue: '',
  credentials: { u: 'userPassword' },
};
/** Rule H: the one table of credential short options. */
const SHORT_OPTIONS: ReadonlyMap<string, ShortOptions> = new Map([
  [
    'curl',
    {
      takesValue: 'AbcCdDeEFHKmoPQrtTuUwxXyYz',
      credentials: { u: 'userPassword', U: 'userPassword', E: 'userPassword' },
    },
  ],
  ['mysql', MYSQL_OPTIONS],
  ['mariadb', MYSQL_OPTIONS],
  ['mysqldump', MYSQL_OPTIONS],
  ['mysqladmin', MYSQL_OPTIONS],
  ['sshpass', { takesValue: 'dfpP', credentials: { p: 'password' } }],
  ['redis-cli', { takesValue: 'adhinprsu', credentials: { a: 'password' } }],
  // `-u` takes no value here.
  ['date', { takesValue: '', credentials: {} }],
  ['ls', { takesValue: '', credentials: {} }],
  ['sort', { takesValue: '', credentials: {} }],
  ['uniq', { takesValue: '', credentials: {} }],
]);
/** Long options holding `user:password` for every program. */
const LONG_USER_OPTIONS: readonly string[] = [
  '--user',
  '--proxy-user',
  '--cert',
  '--proxy-cert',
];
/** Words before a command's program. */
const PREFIX_WORDS = new Set([
  '!',
  '{',
  'if',
  'then',
  'else',
  'elif',
  'do',
  'while',
  'until',
  'time',
  'exec',
  'command',
  'builtin',
  'nohup',
]);

/** A simple command's program, without its directory. */
function programOf(words: readonly ShellWord[]): string {
  for (const word of words) {
    const shape = shapeOf(word);
    if (PREFIX_WORDS.has(shape) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(shape))
      continue;
    return shape.slice(shape.lastIndexOf('/') + 1);
  }
  return '';
}

/** A `user:password` value whose password half is not one env expansion. */
function literalUserPassword(value: ShellWord): boolean {
  const colon = shapeOf(value).indexOf(':');
  if (colon === -1) return false;
  const password = value.slice(colon + 1);
  return password.length > 0 && !isSingleEnv(password);
}

/**
 * Rule H: the argument list with each short-option group split the way the
 * program reads it. At the first letter that takes a value, the group ends:
 * a credential option becomes `-<letter>`, any other becomes `-<letter>`
 * too, and a value in the same word becomes the next word. Groups the
 * table can't read (an expansion, a `=`) stay as written.
 */
function splitShortOptions(
  words: readonly ShellWord[],
  options: ShortOptions,
): ShellWord[] {
  const argv: ShellWord[] = [];
  for (const word of words) {
    const shape = shapeOf(word);
    const plain = /^-[A-Za-z0-9#]/.test(shape) && !CREDENTIAL_FLAG.test(shape);
    let split = false;
    for (let index = 1; plain && index < word.length; index += 1) {
      const atom = word[index];
      if (atom === undefined || !('literal' in atom)) break;
      const letter = atom.literal;
      if (!/^[A-Za-z0-9#]$/.test(letter)) break;
      if (
        letter in options.credentials ||
        options.takesValue.includes(letter)
      ) {
        argv.push([{ literal: '-' }, { literal: letter }]);
        const rest = word.slice(index + 1);
        if (rest.length > 0) argv.push(rest);
        split = true;
        break;
      }
    }
    if (!split) argv.push(word);
  }
  return argv;
}

/** The kind of credential option `shape` is, for `program`'s options. */
function credentialOption(
  shape: string,
  options: ShortOptions,
): CredentialKind | undefined {
  if (LONG_USER_OPTIONS.includes(shape)) return 'userPassword';
  const short = /^-([A-Za-z0-9#])$/.exec(shape)?.[1];
  return short === undefined ? undefined : options.credentials[short];
}

/**
 * Rule S⁗ for one simple command: true when a credential slot holds
 * anything but one env expansion, or a word holds what
 * {@link findSecretSpans} reports outside its allowed slots. Rule G: a
 * command with a heredoc and any credential slot is refused, whatever the
 * slot holds, since the heredoc body is not read.
 */
function commandHoldsLiteral(command: SimpleCommand, depth: number): boolean {
  const options =
    SHORT_OPTIONS.get(programOf(command.words)) ?? DEFAULT_OPTIONS;
  const words = splitShortOptions(command.words, options);
  const { heredoc } = command;
  for (const [position, word] of words.entries()) {
    const shape = shapeOf(word);
    const next = words[position + 1];
    const allowed = new Set<number>();
    for (const match of shape.matchAll(CREDENTIAL_SLOT)) {
      if (heredoc) return true;
      const name = match[1] ?? '';
      const start = match.index;
      let value: ShellWord = word.slice(start + match[0].length);
      if (trimAtoms(value).length === 0 && next !== undefined) {
        // `password: value` across words: the value is the next word,
        // after a scheme word for a scheme header.
        const scheme =
          SCHEME_HEADERS.includes(name.toLowerCase()) &&
          SCHEME_WORD.test(shapeOf(next));
        value = (scheme ? words[position + 2] : next) ?? [];
        if (value.length > 0 && !isSingleEnv(value)) return true;
      } else if (
        trimAtoms(value).length > 0 &&
        !isSingleEnv(credentialPart(name, value))
      )
        return true;
      for (let index = start; index < word.length; index += 1)
        allowed.add(index);
    }
    if (
      CREDENTIAL_FLAG.test(shape) &&
      (heredoc || (next !== undefined && !isSingleEnv(next)))
    )
      return true;
    // URL userinfo: `scheme://user:password@host`.
    for (const match of shape.matchAll(/:\/\/([^/?#@\s]*)@/g)) {
      const start = match.index + 3;
      const userinfo = word.slice(start, start + (match[1] ?? '').length);
      if (heredoc || literalUserPassword(userinfo)) return true;
    }
    // Rule H: a credential option and its value, `-u` / `--user` split at
    // the first colon whatever the username is.
    const long = LONG_USER_OPTIONS.find((name) => shape.startsWith(`${name}=`));
    const kind =
      long === undefined ? credentialOption(shape, options) : 'userPassword';
    const value = long === undefined ? next : word.slice(long.length + 1);
    if (kind !== undefined && heredoc) return true;
    if (
      value !== undefined &&
      (kind === 'userPassword'
        ? literalUserPassword(value)
        : kind === 'password' && !isSingleEnv(value))
    )
      return true;
    if (findSecretSpans(textOf(word, allowed)).length > 0) return true;
    // A word that may itself be code (`bash -c '…'`): screened as code.
    if (
      /[\s'"`\;&|()<>]/.test(shape.replace(/\0/g, '')) &&
      holdsLiteralCredential(textOf(word, new Set()), true, depth + 1)
    )
      return true;
  }
  return false;
}

/** Rule S⁗ for shell text, its substitutions and comments included. */
function holdsLiteralCredential(
  code: string,
  lenient: boolean,
  depth: number,
): boolean {
  if (depth > MAX_NESTING) return true;
  const tokenized = tokenize(code, lenient);
  if (tokenized === null) return true;
  return (
    tokenized.nested.some((inner) =>
      holdsLiteralCredential(inner.code, inner.lenient, depth + 1),
    ) ||
    tokenized.commands.some((command) => commandHoldsLiteral(command, depth))
  );
}

/**
 * Rules K, D and E, decided once for every surface: the secret hint
 * (best-effort, rule K), the invisible-character rule (rule D) and a
 * verdict that holds none of the command (rule E).
 */
export function screenWakeCheckCommand(command: string): WakeCheckScreen {
  const secret = holdsLiteralCredential(command, false, 0);
  const invisible = new RegExp(INVISIBLE.source, 'u').test(command);
  if (!secret && !invisible) return { allowed: true };
  return { allowed: false, reason: secret ? 'secret' : 'invisible' };
}

/**
 * Rule D for display: the command with each invisible character as a
 * `\u{…}` escape. Only for a surface that may already show the command
 * word for word, such as the person's own current check on a card.
 */
export function escapeInvisibleCharacters(command: string): string {
  return command.replace(
    INVISIBLE,
    (character) =>
      `\\u{${(character.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`,
  );
}
