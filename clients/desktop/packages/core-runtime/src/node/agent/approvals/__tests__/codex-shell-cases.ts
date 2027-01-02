export function inCodexShell(command: string): string {
  const parts = command.split("'").map((part) => part && `'${part}'`);
  return `/bin/zsh -lc ${parts.join(`"'"`)}`;
}

export const HIDDEN_IN_CODEX_SHELL: readonly (readonly [
  command: string,
  savedAllow: string,
])[] = [
  ["ls .(e:'touch PWN':)", 'ls *'],
  ["npm test .(e:'touch PWN':)", 'npm test *'],
  ['echo foo() touch PWN\necho', 'echo *'],
  ['rm -rf $=HOME', 'rm *'],
  ['rm -rf $~HOME', 'rm *'],
  ['rm -rf $^V', 'rm *'],
  ['rm -rf "$=V"', 'rm *'],
  ['echo $+V', 'echo *'],
  ['echo $[V]', 'echo *'],
  ["{# '\ntouch PWN\n} #'", '*'],
  ['{rm -rf ~}', '*'],
  ['ls;}ls', '*'],
  ['time {rm -rf ~}', 'time *'],
  ['echo "${(e):-\\$(touch PWN)}"', 'echo *'],
  ['echo ${ touch PWN; }', '*'],
  ['ls &!touch PWN', '*'],
  ["printf -v 'a[$(touch PWN)]' x", 'printf *'],
  ["printf -v 'é[$(touch PWN)]' x", 'printf *'],
  ["typeset '名[$(touch PWN)]=1'", 'typeset *'],
  ["let 'a[<(touch PWN)]=1'", 'let *'],
  ["typeset 'a[>(touch PWN)]=1'", 'typeset *'],
  ["ls # it's\ntouch PWN", 'ls *'],
  ["echo 'a", 'echo *'],
];

export const PLAIN_IN_CODEX_SHELL: readonly string[] = [
  'git commit -m "fix (x)"',
  "rg 'foo(bar)' src",
  'echo {a,b}',
  'find . -exec wc {} +',
  'echo $HOME',
  "git commit -m '[CAN-9909] Fix `foo` and $(bar)'",
  "jq '.[0].name' f",
  "rg 'a[0]' src",
  "rg '[a-z]+(foo)' src",
  'cp {} {}/x',
  "echo '$=HOME ${(e)x}'",
  'echo "\\$=HOME"',
  'echo "${HOME}/x"',
];
