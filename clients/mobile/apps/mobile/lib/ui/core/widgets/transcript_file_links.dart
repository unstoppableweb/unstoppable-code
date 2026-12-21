import 'package:flutter/widgets.dart';

/// Opts a transcript into opening the workspace files its agent links to
/// (web's `TranscriptFileLinkInteractionProvider`, CAN-3172). Transcript
/// markdown comes from an agent, so a path-like target (`src/a.ts`,
/// `/workspace/src/a.ts`, `file:///workspace/src/a.ts`, with an optional
/// `:12` line suffix) names a file in its working directory. Without this
/// scope, or with a null [open], those links stay inert.
///
/// With [files], a path written as inline code (`` `docs/report.md` ``)
/// opens too, but only once the computer confirms the file exists, so code
/// that merely looks like a path never looks tappable.
class TranscriptFileLinks extends InheritedWidget {
  const TranscriptFileLinks({
    super.key,
    required this.open,
    this.files,
    required super.child,
  });

  /// Opens [href] in the viewer, or tells the person why it can't. Null
  /// where files can't open, so the scope's place in the tree never moves.
  final ValueChanged<String>? open;

  /// Confirms inline-code paths; null leaves inline code as code.
  final TranscriptFileCheck? files;

  static TranscriptFileLinks? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<TranscriptFileLinks>();

  /// Links read [open] when tapped, so only turning it on or off, or
  /// changing the checker, rebuilds.
  @override
  bool updateShouldNotify(TranscriptFileLinks oldWidget) =>
      (open == null) != (oldWidget.open == null) ||
      !identical(files, oldWidget.files);
}

/// Whether the computer has the file an inline-code path names. Notifies
/// when paths it could not answer are worth asking about again, such as
/// when the computer comes back online.
abstract interface class TranscriptFileCheck implements Listenable {
  /// The answer this phone already has for [path], or null when it has not
  /// asked or the answer went stale.
  bool? known(String path);

  /// Asks the computer about [path], once at a time per path. Completes
  /// false when the file is missing or the answer couldn't be read.
  Future<bool> check(String path);
}

/// Whether a link that is not a web link may name a workspace file: a path,
/// a `file:` URL, or a Windows drive path. Other schemes stay inert.
bool isFileLinkCandidate(String href) {
  final target = href.trim();
  if (target.isEmpty || target.startsWith('#')) return false;
  // A colon before digits is a line suffix (`README.md:12`), not a scheme.
  final scheme = RegExp(
    r'^([a-zA-Z][a-zA-Z0-9+.-]*):(?!\d)',
  ).firstMatch(target);
  if (scheme == null) return true;
  final name = scheme.group(1)!.toLowerCase();
  // `C:\work\a.ts` parses as scheme `c`.
  return name == 'file' || name.length == 1;
}

/// A trailing line suffix (`:12`, `:12-20`, `:12:4`, `#L12`), loosely: the
/// computer applies the shared grammar when it resolves the path.
final _lineSuffix = RegExp(r'(?::\d[\d:-]*|#L\d[\dLC-]*)$');

/// Characters that never appear in a path an agent names as a file, but do
/// in code that only looks like one (globs, calls, URLs, assignments).
final _notPath = RegExp(r'''[\s*?{}()<>|"'`=;,!$^~\[\]]''');

/// A file extension with at least one letter, so `v1.2.3` is not a file.
final _extension = RegExp(r'\.[A-Za-z0-9_-]*[A-Za-z][A-Za-z0-9_-]*$');

/// Extensions a bare file name (no folder) must have to be checked, so
/// dotted code such as `widget.text`, `os.path` or `console.log` is not sent
/// to the computer. A path with a folder may have any extension.
// dart format off
const _fileExtensions = {
  'md', 'mdx', 'markdown', 'txt', 'rst', 'adoc', 'html', 'htm', 'css', 'scss',
  'less', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'json',
  'jsonc', 'json5', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'xml', 'svg',
  'csv', 'tsv', 'sql', 'graphql', 'gql', 'proto', 'dart', 'rs', 'go', 'py',
  'rb', 'php', 'java', 'kt', 'kts', 'swift', 'mm', 'c', 'h', 'cc', 'cpp',
  'hpp', 'cs', 'scala', 'clj', 'ex', 'exs', 'erl', 'hs', 'lua', 'jl', 'pl',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'vue', 'svelte', 'astro',
  'gradle', 'lock', 'tf', 'hcl', 'nix', 'plist', 'pbxproj', 'xcconfig', 'png',
  'jpg', 'jpeg', 'gif', 'webp', 'ico', 'pdf', 'ipynb', 'patch', 'diff', 'mod',
  'sum',
};
// dart format on

/// Git remote names whose `name/branch` reads like a path.
const _remoteNames = {'origin', 'upstream'};

/// Whether inline code reads like a file path worth asking the computer
/// about: one token with a folder (`src/a.ts`) or a file extension
/// (`README.md`), optionally with a line suffix. Not a URL, flag, package
/// scope, glob or folder.
bool isInlineCodeFilePath(String code) {
  if (code.isEmpty || code.length > 300) return false;
  if (_notPath.hasMatch(code) || code.contains('://')) return false;
  if (code.startsWith('-') || code.startsWith('@')) return false;
  final path = code.replaceFirst(_lineSuffix, '');
  if (path.isEmpty || path.endsWith('/') || path.endsWith(r'\')) {
    return false;
  }
  final name = path.split(RegExp(r'[/\\]')).last;
  if (name.isEmpty || name == '.' || name == '..') return false;
  if (path.length > name.length) {
    // A branch on a remote (`origin/develop`) is not a file.
    if (_remoteNames.contains(path.split('/').first)) return false;
    // With a folder: any extension, or none (`src/Makefile`). A Windows
    // drive path needs an extension, since `C:` reads like a scheme.
    return _extension.hasMatch(name) || !path.contains(':');
  }
  // A dotfile (`.env`, `.env.example`) is a file name as a whole; otherwise
  // the extension must be one files commonly have.
  if (name.startsWith('.')) return name.length > 1;
  final dot = name.lastIndexOf('.');
  return dot > 0 &&
      _fileExtensions.contains(name.substring(dot + 1).toLowerCase());
}
