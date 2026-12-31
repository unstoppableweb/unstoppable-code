import { homedir } from 'node:os';
import path from 'node:path';
import {
  parseShell,
  type ShellSegment,
  type ShellWord,
} from './code-graph-shell';

export interface SourceSearchScan {
  broadSearch: string | undefined;
  otherWork: boolean;
}

interface SearchScope {
  worktreeRoot: string;
  cwd: string;
  sourceExtensions: ReadonlySet<string>;
  customExtensions: boolean;
  isDirectory: (filePath: string) => boolean | undefined;
}

interface Operand {
  text: string;
  glob: boolean;
  unresolved: boolean;
}

interface ParsedArguments {
  positionals: Operand[];
  afterSeparator: Operand[] | undefined;
  options: { name: string; value: string | undefined }[];
}

const GRAPH_SOURCE_EXTENSIONS = [
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.swift',
];
const GRAPH_SOURCE_TYPES = new Set([
  'ts',
  'tsx',
  'typescript',
  'js',
  'jsx',
  'javascript',
  'swift',
]);
const DOCUMENT_TYPES = new Set([
  'config',
  'css',
  'csv',
  'html',
  'json',
  'jsonl',
  'log',
  'markdown',
  'md',
  'mdx',
  'svg',
  'toml',
  'txt',
  'xml',
  'yaml',
  'yml',
]);
const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  'vendor',
  'dist',
  'build',
  'out',
  'coverage',
  'playwright-report',
  'test-results',
  'docs',
  'doc',
  'documentation',
]);
const GLOB_CHARACTER = /[*?[]/;
const NAMED_FILE_GLOB = /^[\w-][\w.-]{2,}[^/]*\.[^/]*$/;

const words = (list: string): ReadonlySet<string> => new Set(list.split(' '));

const SHELL_KEYWORDS = words(
  'if then elif else fi do done while until ! { } time',
);
const TRANSPARENT_COMMANDS = words('command builtin exec env nohup sudo nice');
const SETUP_COMMANDS = words(
  'cd pushd popd echo printf true false : set shopt export local declare typeset unset read shift pwd exit return break continue wait test [ [[ esac',
);
const FILTER_COMMANDS = words(
  'head tail cut sort uniq wc grep egrep fgrep rg sed awk tr cat column nl jq less more fold',
);
const SHELLS = words('bash sh zsh');
const VALUE_OPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  rg: words(
    '-A -B -C -E -M -T -d -e -f -g -j -m -r -t --after-context --before-context --color --colors --context --context-separator --encoding --engine --field-context-separator --field-match-separator --file --generate --glob --iglob --ignore-file --max-columns --max-count --max-depth --max-filesize --path-separator --pre --pre-glob --regexp --replace --sort --sortr --threads --type --type-add --type-clear --type-not',
  ),
  grep: words(
    '-A -B -C -D -d -e -f -m --after-context --before-context --binary-files --context --devices --directories --exclude --exclude-dir --exclude-from --file --include --label --max-count --regexp',
  ),
  'git grep': words(
    '-A -B -C -e -f -m -O --after-context --before-context --context --max-count --max-depth --threads',
  ),
  fd: words(
    '-E -S -c -d -e -j -o -t -x -X --base-directory --changed-before --changed-within --color --exact-depth --exclude --exec --exec-batch --extension --max-depth --max-results --min-depth --owner --search-path --size --threads --type',
  ),
  ag: words(
    '-A -B -C -G -W -m -p --after --before --context --depth --file-search-regex --ignore --ignore-dir --max-count --path-to-ignore --width --workers',
  ),
  ack: words(
    '-A -B -C -m --after-context --before-context --context --ignore-dir --ignore-file --max-count --type',
  ),
};
const PATTERN_OPTIONS = words('-e -f --regexp --file');
const INCLUDE_OPTIONS = words(
  '-g --glob --iglob --include -G --file-search-regex',
);
const FIND_PATH_TESTS = words(
  '-name -iname -path -ipath -wholename -iwholename -regex -iregex',
);
const READ_ONLY_FIND_COMMANDS = words(
  'grep egrep fgrep rg ls cat head tail wc echo printf stat file du',
);

export function sourceSearchScope(
  worktreeRoot: string,
  isDirectory: SearchScope['isDirectory'],
  customSourceExtensions: readonly string[] = [],
): SearchScope {
  const extensions = customSourceExtensions.map((extension) =>
    (extension.startsWith('.') ? extension : `.${extension}`).toLowerCase(),
  );
  return {
    worktreeRoot: path.resolve(worktreeRoot),
    cwd: path.resolve(worktreeRoot),
    sourceExtensions: new Set([...GRAPH_SOURCE_EXTENSIONS, ...extensions]),
    customExtensions: extensions.some(
      (extension) => !GRAPH_SOURCE_EXTENSIONS.includes(extension),
    ),
    isDirectory,
  };
}

function expandBraces(text: string): string[] {
  const match = /^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/s.exec(text);
  const [, before = '', choices = '', after = ''] = match ?? [];
  return match
    ? choices
        .split(',')
        .flatMap((choice) => expandBraces(`${before}${choice}${after}`))
    : [text];
}

function isSkippedPath(relativePath: string): boolean {
  return relativePath
    .split(/[\\/]/)
    .some(
      (segment) =>
        SKIPPED_DIRECTORIES.has(segment) || /^\.[^.*?[]/.test(segment),
    );
}

function selectsNoSource(selector: string, scope: SearchScope): boolean {
  return expandBraces(selector).every((choice) => {
    const inWorktree = path.isAbsolute(choice)
      ? path.relative(scope.worktreeRoot, choice)
      : choice;
    if (isSkippedPath(inWorktree)) return true;
    const name = choice.slice(choice.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.');
    if (dot < 0) return name !== '' && !GLOB_CHARACTER.test(name);
    const extension = name.slice(dot).toLowerCase();
    return (
      /^\.[\w-]+$/.test(extension) && !scope.sourceExtensions.has(extension)
    );
  });
}

function typeHasNoSource(type: string, scope: SearchScope): boolean {
  return (
    DOCUMENT_TYPES.has(type) ||
    (!scope.customExtensions && !GRAPH_SOURCE_TYPES.has(type))
  );
}

function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function reachesSourceDirectory(target: string, scope: SearchScope): boolean {
  const resolved = path.resolve(scope.cwd, target);
  if (contains(resolved, scope.worktreeRoot)) return true;
  return (
    contains(scope.worktreeRoot, resolved) &&
    !isSkippedPath(path.relative(scope.worktreeRoot, resolved))
  );
}

function isBroadTarget(target: Operand, scope: SearchScope): boolean {
  if (target.unresolved) {
    const literal = target.text.slice(0, target.text.lastIndexOf('/') + 1);
    return reachesSourceDirectory(literal || '.', scope);
  }
  const choices = target.glob ? expandBraces(target.text) : [target.text];
  return choices.some((choice) => {
    const wildcard = target.glob ? choice.search(GLOB_CHARACTER) : -1;
    if (wildcard >= 0) {
      const literal = choice.slice(0, choice.lastIndexOf('/', wildcard) + 1);
      if (NAMED_FILE_GLOB.test(choice.slice(literal.length))) return false;
      return (
        reachesSourceDirectory(literal || '.', scope) &&
        !selectsNoSource(choice, scope)
      );
    }
    if (!reachesSourceDirectory(choice, scope)) return false;
    const directory = scope.isDirectory(path.resolve(scope.cwd, choice));
    return directory ?? path.extname(choice) === '';
  });
}

function parseArguments(
  operands: readonly Operand[],
  valueOptions: ReadonlySet<string>,
): ParsedArguments {
  const parsed: ParsedArguments = {
    positionals: [],
    afterSeparator: undefined,
    options: [],
  };
  for (let index = 0; index < operands.length; index += 1) {
    const operand = operands[index];
    if (operand === undefined) break;
    const { text } = operand;
    if (text === '--') {
      parsed.afterSeparator = operands.slice(index + 1);
      break;
    }
    if (!/^-./.test(text)) {
      parsed.positionals.push(operand);
      continue;
    }
    if (text.startsWith('--')) {
      const equals = text.indexOf('=');
      const name = equals < 0 ? text : text.slice(0, equals);
      if (equals < 0 && valueOptions.has(name)) index += 1;
      parsed.options.push({
        name,
        value:
          equals < 0
            ? valueOptions.has(name)
              ? operands[index]?.text
              : undefined
            : text.slice(equals + 1),
      });
      continue;
    }
    for (let letter = 1; letter < text.length; letter += 1) {
      const name = `-${text.charAt(letter)}`;
      if (!valueOptions.has(name)) {
        parsed.options.push({ name, value: undefined });
        continue;
      }
      const attached = text.slice(letter + 1);
      if (!attached) index += 1;
      parsed.options.push({
        name,
        value: attached || operands[index]?.text,
      });
      break;
    }
  }
  return parsed;
}

function optionValues(
  { options }: ParsedArguments,
  names: ReadonlySet<string>,
): string[] {
  return options.flatMap(({ name, value }) =>
    names.has(name) && value !== undefined ? [value] : [],
  );
}

const hasOption = (parsed: ParsedArguments, names: string): boolean =>
  parsed.options.some(({ name }) => words(names).has(name));

function listsOneLevel(depths: readonly string[]): boolean {
  return depths.some((depth) => depth === '0' || depth === '1');
}

function onlyDocuments(
  selectors: readonly string[],
  types: readonly string[],
  scope: SearchScope,
): boolean {
  const included = selectors.filter((selector) => !selector.startsWith('!'));
  return (
    included.length + types.length > 0 &&
    included.every((selector) => selectsNoSource(selector, scope)) &&
    types.every((type) => typeHasNoSource(type, scope))
  );
}

function hasBroadTarget(
  targets: readonly Operand[],
  scope: SearchScope,
): boolean {
  return targets.length === 0
    ? reachesSourceDirectory('.', scope)
    : targets.some((target) => isBroadTarget(target, scope));
}

function isBroadContentSearch(
  tool: string,
  operands: readonly Operand[],
  readsStdin: boolean,
  scope: SearchScope,
): boolean {
  const parsed = parseArguments(operands, VALUE_OPTIONS[tool] ?? new Set());
  if (hasOption(parsed, '--help --version --type-list --help-types'))
    return false;
  const noPattern =
    optionValues(parsed, PATTERN_OPTIONS).length > 0 ||
    hasOption(parsed, '--files');
  const targets = [...parsed.positionals, ...(parsed.afterSeparator ?? [])];
  if (!noPattern) targets.shift();
  const recursive =
    tool !== 'grep' ||
    hasOption(parsed, '-r -R --recursive --dereference-recursive') ||
    optionValues(parsed, words('-d --directories')).includes('recurse');
  if (targets.length === 0 && (readsStdin || !recursive)) return false;
  if (
    listsOneLevel(optionValues(parsed, words('-d --max-depth --depth'))) ||
    onlyDocuments(
      optionValues(parsed, INCLUDE_OPTIONS),
      tool === 'rg' || tool === 'ack'
        ? optionValues(parsed, words('-t --type'))
        : [],
      scope,
    )
  )
    return false;
  const searched = recursive
    ? targets
    : targets.filter(
        (target) =>
          !target.unresolved &&
          target.glob &&
          expandBraces(target.text).some((choice) =>
            GLOB_CHARACTER.test(choice),
          ),
      );
  if (!recursive && searched.length === 0) return false;
  return hasBroadTarget(searched, scope);
}

function isBroadGitGrep(
  operands: readonly Operand[],
  scope: SearchScope,
): boolean {
  const parsed = parseArguments(
    operands,
    VALUE_OPTIONS['git grep'] ?? new Set(),
  );
  const positionals = [...parsed.positionals];
  if (optionValues(parsed, PATTERN_OPTIONS).length === 0) positionals.shift();
  const pathspecs = (parsed.afterSeparator ?? positionals)
    .filter(
      ({ text }) =>
        !/^:(?:[!^]|\([^)]*exclude)/.test(text) &&
        (parsed.afterSeparator !== undefined ||
          !/^(?:HEAD\b.*|origin\/.*|[0-9a-f]{7,40})$/.test(text)),
    )
    .map(({ text, unresolved }) => {
      const pathspec = text.replace(/^:\([^)]*\)/, '');
      return {
        text: pathspec,
        glob: GLOB_CHARACTER.test(pathspec),
        unresolved,
      };
    });
  return hasBroadTarget(pathspecs, scope);
}

function isBroadFileNameSearch(
  operands: readonly Operand[],
  scope: SearchScope,
): boolean {
  const parsed = parseArguments(operands, VALUE_OPTIONS.fd ?? new Set());
  const [pattern, ...paths] = [
    ...parsed.positionals,
    ...(parsed.afterSeparator ?? []),
  ];
  const targets = [
    ...paths,
    ...optionValues(parsed, words('--search-path --base-directory')).map(
      (text) => ({ text, glob: false, unresolved: false }),
    ),
  ];
  if (listsOneLevel(optionValues(parsed, words('-d --max-depth'))))
    return false;
  const extensions = optionValues(parsed, words('-e --extension'));
  const selectors =
    extensions.length > 0
      ? extensions.map((extension) => `*.${extension.replace(/^\./, '')}`)
      : pattern && /\.\w+\$?$/.test(pattern.text)
        ? [pattern.text.replace(/\\?(\.\w+)\$?$/, '$1')]
        : [];
  return !onlyDocuments(selectors, [], scope) && hasBroadTarget(targets, scope);
}

interface FindScan {
  broad: boolean;
  otherWork: boolean;
}

function scanFind(operands: readonly Operand[], scope: SearchScope): FindScan {
  const start = operands.findIndex(({ text }) => /^(?:-.|[(!])/.test(text));
  const targets = operands.slice(0, start < 0 ? operands.length : start);
  const expression = operands.slice(targets.length).map(({ text }) => text);
  const selectors: string[] = [];
  let otherWork = false;
  let shallow = false;
  let alternatives = false;
  expression.forEach((token, index) => {
    const value = expression[index + 1] ?? '';
    if (token === '-maxdepth') shallow = listsOneLevel([value]);
    if (token === '-o' || token === '-or') alternatives = true;
    if (token === '-delete') otherWork = true;
    if (/^-(?:exec|execdir|ok|okdir)$/.test(token))
      otherWork ||= !READ_ONLY_FIND_COMMANDS.has(path.basename(value));
    const negated = /^(?:!|-not)$/.test(expression[index - 1] ?? '');
    const pruned = expression[index + 2] === '-prune';
    if (FIND_PATH_TESTS.has(token) && !negated && !pruned)
      selectors.push(value);
  });
  const documents = alternatives
    ? onlyDocuments(selectors, [], scope)
    : selectors.some((selector) => selectsNoSource(selector, scope));
  return {
    broad: !shallow && !documents && hasBroadTarget(targets, scope),
    otherWork,
  };
}

type Variables = Map<string, readonly string[]>;

function expandWord(word: ShellWord, variables: Variables): Operand[] {
  let operands: Operand[] = [{ text: '', glob: false, unresolved: false }];
  for (const [position, part] of word.parts.entries()) {
    const values = part.kind === 'variable' ? variables.get(part.name) : [];
    if (part.kind === 'text') {
      const value =
        position === 0 && !part.quoted
          ? part.value.replace(/^~(?=\/|$)/, homedir())
          : part.value;
      operands = operands.map((operand) => ({
        ...operand,
        text: operand.text + value,
        glob: operand.glob || (!part.quoted && /[*?[{]/.test(part.value)),
      }));
    } else if (values === undefined || values.length === 0) {
      operands = operands.map((operand) => ({
        ...operand,
        text: operand.unresolved ? operand.text : `${operand.text}$`,
        unresolved: true,
      }));
    } else {
      operands = operands
        .flatMap((operand) =>
          values.map((value) => ({
            ...operand,
            text: operand.text + value,
            glob: operand.glob || GLOB_CHARACTER.test(value),
          })),
        )
        .slice(0, 200);
    }
  }
  return operands;
}

function assignVariable(word: ShellWord, variables: Variables): boolean {
  const [first] = word.parts;
  const match =
    first?.kind === 'text' && !first.quoted
      ? /^([A-Za-z_][A-Za-z0-9_]*)\+?=(.*)$/s.exec(first.value)
      : null;
  if (!match || first?.kind !== 'text') return false;
  const [, name = '', value = ''] = match;
  const operands = expandWord(
    {
      parts: [{ ...first, value }, ...word.parts.slice(1)],
      redirect: undefined,
    },
    variables,
  );
  if (operands.some(({ unresolved }) => unresolved)) variables.delete(name);
  else
    variables.set(
      name,
      operands.flatMap(({ text }) => text.split(/\s+/).filter(Boolean)),
    );
  return true;
}

function commandWords(segment: ShellSegment, variables: Variables): Operand[] {
  const remaining = segment.words.filter(
    ({ redirect }) => redirect === undefined,
  );
  while (remaining.length > 0) {
    const [first] = remaining;
    if (first === undefined) break;
    const only = first.parts.length === 1 ? first.parts[0] : undefined;
    const text = only?.kind === 'text' && !only.quoted ? only.value : '';
    if (text === 'for' || text === 'select' || text === 'case') {
      const [, name, , ...values] = remaining;
      const [variable] = name ? expandWord(name, variables) : [];
      const items = values.flatMap((value) => expandWord(value, variables));
      if (variable && text === 'for') {
        if (items.some(({ unresolved }) => unresolved))
          variables.delete(variable.text);
        else
          variables.set(
            variable.text,
            items.map((item) => item.text),
          );
      }
      return [];
    }
    if (assignVariable(first, variables) || SHELL_KEYWORDS.has(text)) {
      remaining.shift();
      continue;
    }
    if (!TRANSPARENT_COMMANDS.has(text)) break;
    remaining.shift();
    while (
      /^-/.test(expandWord(remaining[0] ?? first, variables)[0]?.text ?? '')
    )
      remaining.shift();
  }
  return remaining.flatMap((word) => expandWord(word, variables));
}

function writesFile(segment: ShellSegment, variables: Variables): boolean {
  return segment.words.some(
    (word) =>
      word.redirect === 'output' &&
      expandWord(word, variables).some(
        ({ text }) => !/^(?:\/dev\/(?:null|stdout|stderr)|\d+|-)$/.test(text),
      ),
  );
}

function filtersPipe(command: string, operands: readonly Operand[]): boolean {
  const name =
    command === 'xargs'
      ? path.basename(
          operands.find(({ text }) => !/^(?:-|\d+$|\{\})/.test(text))?.text ??
            '',
        )
      : command;
  return (
    FILTER_COMMANDS.has(name) &&
    !(name === 'sed' && operands.some(({ text }) => /^-[a-zA-Z]*i/.test(text)))
  );
}

function scanCommands(
  source: string,
  scope: SearchScope,
  variables: Variables,
  depth: number,
): SourceSearchScan {
  const result: SourceSearchScan = { broadSearch: undefined, otherWork: false };
  const outer: string[] = [];
  const include = (nested: SourceSearchScan): void => {
    result.broadSearch ??= nested.broadSearch;
    result.otherWork ||= nested.otherWork;
  };

  for (const segment of parseShell(source)) {
    for (let opened = 0; opened < segment.opensSubshell; opened += 1)
      outer.push(scope.cwd);
    if (depth > 0)
      for (const { parts } of segment.words)
        for (const part of parts)
          if (part.kind === 'substitution')
            include(
              scanCommands(
                part.body,
                { ...scope },
                new Map(variables),
                depth - 1,
              ),
            );

    const [executable, ...operands] = commandWords(segment, variables);
    const command = path.basename(executable?.text ?? '');
    const readsStdin =
      segment.pipedInput ||
      segment.words.some(({ redirect }) => redirect === 'input');
    let broad = false;
    let otherWork = writesFile(segment, variables);
    if (command === 'cd' || command === 'pushd') {
      const target = operands.find(({ text }) => !/^-./.test(text));
      if (target && !target.unresolved)
        scope.cwd = path.resolve(scope.cwd, target.text);
    } else if (command === 'rg' || command === 'ag' || command === 'ack') {
      broad = isBroadContentSearch(command, operands, readsStdin, scope);
      otherWork ||= !broad && !segment.pipedInput;
    } else if (/^[efu]?grep$/.test(command)) {
      broad = isBroadContentSearch('grep', operands, readsStdin, scope);
      otherWork ||= !broad && !segment.pipedInput;
    } else if (command === 'fd' || command === 'fdfind') {
      broad = isBroadFileNameSearch(operands, scope);
      otherWork ||= !broad;
    } else if (command === 'find') {
      const found = scanFind(operands, scope);
      broad = found.broad;
      otherWork ||= found.otherWork || !broad;
    } else if (command === 'git') {
      const subcommand = operands.findIndex(
        ({ text }, index) =>
          !text.startsWith('-') &&
          !/^-[Cc]$/.test(operands[index - 1]?.text ?? ''),
      );
      const directory =
        operands[operands.findIndex(({ text }) => text === '-C') + 1];
      broad =
        operands[subcommand]?.text === 'grep' &&
        isBroadGitGrep(operands.slice(subcommand + 1), {
          ...scope,
          cwd:
            operands[0]?.text === '-C' && directory && !directory.unresolved
              ? path.resolve(scope.cwd, directory.text)
              : scope.cwd,
        });
      otherWork ||= !broad;
    } else if (
      SHELLS.has(command) &&
      /^-[a-z]*c$/.test(operands[0]?.text ?? '') &&
      depth > 0
    ) {
      include(
        scanCommands(
          operands[1]?.text ?? '',
          { ...scope },
          new Map(variables),
          depth - 1,
        ),
      );
    } else if (command !== '') {
      otherWork ||=
        !SETUP_COMMANDS.has(command) &&
        !(segment.pipedInput && filtersPipe(command, operands));
    }
    if (broad) result.broadSearch ??= segment.text;
    result.otherWork ||= otherWork;
    for (let closed = 0; closed < segment.closesSubshell; closed += 1)
      scope.cwd = outer.pop() ?? scope.cwd;
  }
  return result;
}

export function scanShellSearches(
  command: string,
  scope: SearchScope,
): SourceSearchScan {
  return scanCommands(command, { ...scope }, new Map(), 3);
}

function hasWildcard(selector: string): boolean {
  return expandBraces(selector).some((choice) => GLOB_CHARACTER.test(choice));
}

export function isBroadGrepCall(
  input: {
    path: string | undefined;
    glob: string | undefined;
    type: string | undefined;
  },
  scope: SearchScope,
): boolean {
  return (
    !onlyDocuments(
      input.glob === undefined ? [] : input.glob.split(/\s+/),
      input.type === undefined ? [] : [input.type],
      scope,
    ) &&
    isBroadTarget(
      { text: input.path ?? '.', glob: false, unresolved: false },
      scope,
    )
  );
}

export function isBroadGlobCall(
  input: { path: string | undefined; pattern: string | undefined },
  scope: SearchScope,
): boolean {
  const { pattern } = input;
  if (pattern === undefined || !hasWildcard(pattern)) return false;
  return isBroadTarget(
    { text: pattern, glob: true, unresolved: false },
    { ...scope, cwd: path.resolve(scope.cwd, input.path ?? '.') },
  );
}
