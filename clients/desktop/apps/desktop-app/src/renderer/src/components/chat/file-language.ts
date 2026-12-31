export function getMonacoLanguage(
  filename: string,
  languageHint?: string,
): string {
  if (typeof filename !== 'string' || filename.length === 0) {
    return languageHint ?? 'plaintext';
  }

  const base = filename.split(/[\\/]/).pop() ?? filename;
  const lower = base.toLowerCase();

  if (lower === 'dockerfile' || lower.startsWith('dockerfile.')) {
    return 'plaintext';
  }
  if (lower === 'makefile' || lower.startsWith('makefile.')) {
    return 'plaintext';
  }
  if (lower === '.gitignore' || lower === '.gitattributes') {
    return 'plaintext';
  }

  const dotIndex = lower.lastIndexOf('.');
  if (dotIndex < 0) return 'plaintext';
  const ext = lower.slice(dotIndex);

  switch (ext) {
    case '.ts':
    case '.tsx':
      return 'typescript';
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return 'javascript';
    case '.json':
      return 'json';
    case '.css':
      return 'css';
    case '.scss':
      return 'scss';
    case '.less':
      return 'less';
    case '.html':
    case '.htm':
      return 'html';
    case '.md':
      return 'markdown';
    case '.mdx':
      return 'mdx';
    case '.yaml':
    case '.yml':
      return 'yaml';
    case '.py':
      return 'python';
    case '.sh':
    case '.bash':
    case '.zsh':
      return 'shell';
    case '.go':
      return 'go';
    case '.rs':
      return 'rust';
    case '.java':
      return 'java';
    case '.c':
    case '.h':
      return 'c';
    case '.cpp':
    case '.cc':
    case '.cxx':
    case '.hpp':
      return 'cpp';
    case '.cs':
      return 'csharp';
    case '.php':
      return 'php';
    case '.rb':
      return 'ruby';
    case '.swift':
      return 'swift';
    case '.kt':
    case '.kts':
      return 'kotlin';
    case '.sql':
      return 'sql';
    case '.xml':
      return 'xml';
    case '.tex':
    case '.sty':
    case '.cls':
    case '.ltx':
    case '.bbl':
      return 'latex';
    case '.bib':
      return 'bibtex';
    case '.lean':
      return 'lean';
    case '.ini':
      return 'ini';
    case '.tf':
    case '.tfvars':
    case '.hcl':
      return 'hcl';
    case '.toml':
    case '.env':
    case '.txt':
    case '.log':
      return 'plaintext';
    default:
      return languageHint ?? 'plaintext';
  }
}
