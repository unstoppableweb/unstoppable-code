const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
  md: 'markdown',
  markdown: 'markdown',
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  json: 'json',
  py: 'python',
  html: 'html',
  css: 'css',
  sh: 'shell',
  yml: 'yaml',
  yaml: 'yaml',
  txt: 'plaintext',
};

/** Viewer language hint from a filename's extension; undefined when unknown. */
export function languageForFilename(name: string): string | undefined {
  const extension = name.split('.').pop()?.toLowerCase();
  return extension ? LANGUAGE_BY_EXTENSION[extension] : undefined;
}
