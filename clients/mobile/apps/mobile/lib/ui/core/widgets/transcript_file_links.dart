import 'package:flutter/widgets.dart';

class TranscriptFileLinks extends InheritedWidget {
  const TranscriptFileLinks({
    super.key,
    required this.open,
    this.files,
    required super.child,
  });

  final ValueChanged<String>? open;

  final TranscriptFileCheck? files;

  static TranscriptFileLinks? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<TranscriptFileLinks>();

  @override
  bool updateShouldNotify(TranscriptFileLinks oldWidget) =>
      (open == null) != (oldWidget.open == null) ||
      !identical(files, oldWidget.files);
}

abstract interface class TranscriptFileCheck implements Listenable {
  bool? known(String path);

  Future<bool> check(String path);
}

bool isFileLinkCandidate(String href) {
  final target = href.trim();
  if (target.isEmpty || target.startsWith('#')) return false;
  final scheme = RegExp(
    r'^([a-zA-Z][a-zA-Z0-9+.-]*):(?!\d)',
  ).firstMatch(target);
  if (scheme == null) return true;
  final name = scheme.group(1)!.toLowerCase();
  return name == 'file' || name.length == 1;
}

final _lineSuffix = RegExp(r'(?::\d[\d:-]*|#L\d[\dLC-]*)$');

final _notPath = RegExp(r'''[\s*?{}()<>|"'`=;,!$^~\[\]]''');

final _extension = RegExp(r'\.[A-Za-z0-9_-]*[A-Za-z][A-Za-z0-9_-]*$');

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

const _remoteNames = {'origin', 'upstream'};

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
    if (_remoteNames.contains(path.split('/').first)) return false;
    return _extension.hasMatch(name) || !path.contains(':');
  }
  if (name.startsWith('.')) return name.length > 1;
  final dot = name.lastIndexOf('.');
  return dot > 0 &&
      _fileExtensions.contains(name.substring(dot + 1).toLowerCase());
}
