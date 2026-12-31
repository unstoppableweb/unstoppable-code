final RegExp _scheme = RegExp(r'^[A-Za-z][A-Za-z0-9+.-]*:');

String? normalizeFileViewerPath(String path) {
  if (path.startsWith('/') ||
      path.contains(r'\') ||
      _scheme.hasMatch(path) ||
      path.codeUnits.any((unit) => unit < 0x20)) {
    return null;
  }
  final segments = <String>[];
  for (final segment in path.split('/')) {
    if (segment.isEmpty || segment == '.') continue;
    if (segment == '..') {
      if (segments.isEmpty) return null;
      segments.removeLast();
    } else {
      segments.add(segment);
    }
  }
  final normalized = segments.join('/');
  return normalized.isEmpty || _scheme.hasMatch(normalized) ? null : normalized;
}

String? resolveFileViewerLinkPath({
  required String documentPath,
  required String source,
}) {
  final document = normalizeFileViewerPath(documentPath);
  final reference = source.trim().split(RegExp('[?#]')).first;
  if (document == null || reference.isEmpty || _scheme.hasMatch(reference)) {
    return null;
  }
  final String decoded;
  try {
    decoded = Uri.decodeComponent(reference);
  } on ArgumentError {
    return null;
  } on FormatException {
    return null;
  }
  final name = decoded.split('/').last;
  if (decoded.startsWith('/') ||
      _scheme.hasMatch(decoded) ||
      name.isEmpty ||
      name == '.' ||
      name == '..') {
    return null;
  }
  final folder = document.contains('/')
      ? document.substring(0, document.lastIndexOf('/'))
      : '';
  return normalizeFileViewerPath(folder.isEmpty ? decoded : '$folder/$decoded');
}
