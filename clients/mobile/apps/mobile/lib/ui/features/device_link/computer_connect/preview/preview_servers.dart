import 'package:computer_connect_core/computer_connect_core.dart';

final class PreviewServer {
  const PreviewServer({required this.url, required this.label});

  final String url;

  final String label;

  @override
  bool operator ==(Object other) =>
      other is PreviewServer && other.url == url && other.label == label;

  @override
  int get hashCode => Object.hash(url, label);
}

const _maxServersPerScript = 8;
const _maxLineLength = 4096;
final _ansi = RegExp(r'\x1b\[[0-9;?]*[ -/]*[@-~]');

List<PreviewServer> previewServers(List<PreviewScriptView> scripts) {
  final servers = <PreviewServer>[];
  final seen = <String>{};
  for (final script in scripts) {
    final patterns = [
      for (final entry in script.patterns)
        if (_compile(entry.pattern) case final regex?)
          (regex: regex, label: entry.label),
    ];
    var found = 0;
    lines:
    for (final raw in script.lines) {
      final stripped = raw.replaceAll(_ansi, '');
      final line = stripped.length > _maxLineLength
          ? stripped.substring(0, _maxLineLength)
          : stripped;
      if (line.isEmpty) continue;
      for (final pattern in patterns) {
        var produced = false;
        for (final match in pattern.regex.allMatches(line)) {
          final url = previewUrl(_candidate(match));
          if (url == null) continue;
          produced = true;
          if (!seen.add(url)) continue;
          servers.add(
            PreviewServer(url: url, label: pattern.label ?? script.name),
          );
          if (++found >= _maxServersPerScript) break lines;
        }
        if (produced) break;
      }
    }
  }
  return servers;
}

RegExp? _compile(String pattern) {
  try {
    return RegExp(pattern);
  } on FormatException {
    return null;
  }
}

String _candidate(RegExpMatch match) {
  for (var i = 1; i <= match.groupCount; i++) {
    final group = match.group(i);
    if (group != null && group.isNotEmpty) return group;
  }
  return match.group(0) ?? '';
}

String? previewUrl(String text) {
  final trimmed = text.trim();
  final port = int.tryParse(trimmed);
  if (port != null) {
    return port > 0 && port <= 65535 ? 'http://localhost:$port/' : null;
  }
  final uri = Uri.tryParse(trimmed);
  if (uri == null || !uri.hasScheme) return null;
  final scheme = uri.scheme.toLowerCase();
  if (scheme != 'http' && scheme != 'https') return null;
  final host = switch (uri.host.toLowerCase()) {
    '0.0.0.0' || '::' || '::1' => 'localhost',
    final host when host.startsWith('127.') && host != '127.0.0.1' =>
      previewLoopbackHost(host) ? 'localhost' : host,
    final host => host,
  };
  if (!previewLoopbackHost(host)) return null;
  return uri
      .replace(
        userInfo: '',
        host: host,
        path: uri.path.isEmpty ? '/' : uri.path,
      )
      .toString();
}

String? typedPreviewUrl(String text) {
  final trimmed = text.trim();
  return previewUrl(trimmed) ??
      (trimmed.contains('://') ? null : previewUrl('http://$trimmed'));
}

bool previewLoopbackHost(String host) {
  var name = host.toLowerCase();
  while (name.endsWith('.')) {
    name = name.substring(0, name.length - 1);
  }
  if (name.startsWith('[') && name.endsWith(']')) {
    name = name.substring(1, name.length - 1);
  }
  if (name == 'localhost' || name.endsWith('.localhost')) return true;
  if (name == '::1') return true;
  final octets = name.split('.');
  return octets.length == 4 &&
      octets.first == '127' &&
      octets.every((o) {
        final value = int.tryParse(o);
        return value != null && value >= 0 && value <= 255 && '$value' == o;
      });
}

bool previewMayNavigate(Uri url, {required bool mainFrame}) {
  final scheme = url.scheme.toLowerCase();
  if (scheme == 'http' || scheme == 'https') {
    return !mainFrame || previewLoopbackHost(url.host);
  }
  if (scheme == 'about') return mainFrame ? url.path == 'blank' : true;
  return !mainFrame && (scheme == 'data' || scheme == 'blob');
}
