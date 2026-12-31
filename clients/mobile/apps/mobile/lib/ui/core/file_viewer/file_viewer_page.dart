import 'dart:math';

import 'package:mime/mime.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_path.dart';

final class FileViewerPageOrigin {
  const FileViewerPageOrigin._(this.scheme, this.host);

  factory FileViewerPageOrigin.customScheme(String id) =>
      FileViewerPageOrigin._(customSchemeName, '$id.local');

  factory FileViewerPageOrigin.interceptedHttps(String id) =>
      FileViewerPageOrigin._('https', '$id.worktree-file.invalid');

  static const customSchemeName = 'worktree-file';

  final String scheme;
  final String host;

  String get origin => '$scheme://$host';

  Uri url(String path) =>
      Uri(scheme: scheme, host: host, pathSegments: path.split('/'));

  bool owns(Uri url) =>
      url.scheme == scheme && url.host == host && !url.hasPort;

  String? path(Uri url) =>
      owns(url) ? normalizeFileViewerPath(url.pathSegments.join('/')) : null;
}

String fileViewerPageId([Random? random]) {
  final source = random ?? Random.secure();
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return List.generate(
    16,
    (_) => alphabet[source.nextInt(alphabet.length)],
  ).join();
}

bool fileViewerPageMayRead(String path) {
  final segments = path.split('/');
  return !segments.last.startsWith('.') && !segments.contains('.git');
}

String fileViewerPagePolicy(FileViewerPageOrigin origin) => [
  "default-src 'self' ${origin.origin} 'unsafe-inline' data: blob:",
  "script-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

final _doctype = RegExp(r'^\s*(?:﻿)?\s*<!doctype[^>]*>', caseSensitive: false);

String fileViewerPageDocument(String html, FileViewerPageOrigin origin) {
  final policy = fileViewerPagePolicy(origin);
  final meta = '<meta http-equiv="Content-Security-Policy" content="$policy">';
  final doctype = _doctype.firstMatch(html);
  return doctype == null
      ? '$meta$html'
      : '${html.substring(0, doctype.end)}$meta${html.substring(doctype.end)}';
}

enum FileViewerNavigation { allow, openExternally, block }

FileViewerNavigation fileViewerNavigation(
  FileViewerPageOrigin origin,
  Uri url, {
  required bool mainFrame,
  required bool userInitiated,
}) {
  if (origin.owns(url)) return FileViewerNavigation.allow;
  if (!mainFrame) {
    return url.scheme == 'about' && url.path == 'blank'
        ? FileViewerNavigation.allow
        : FileViewerNavigation.block;
  }
  final web = url.scheme == 'https' || url.scheme == 'http';
  return userInitiated && (web || url.scheme == 'mailto')
      ? FileViewerNavigation.openExternally
      : FileViewerNavigation.block;
}

String fileViewerMediaType(String path) {
  final name = path.split('/').last.toLowerCase();
  if (name.endsWith('.mjs')) return 'text/javascript';
  return lookupMimeType(name) ?? 'application/octet-stream';
}
