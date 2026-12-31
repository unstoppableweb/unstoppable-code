import 'dart:convert';

import 'package:icu_kit/icu_kit.dart';

typedef ArtifactSitePage = ({String path, String html});

sealed class ArtifactSiteNavigation {
  const ArtifactSiteNavigation();
}

final class ArtifactSiteTo extends ArtifactSiteNavigation {
  const ArtifactSiteTo(this.path, this.fragment);
  final String path;
  final String? fragment;
}

final class ArtifactSiteMissing extends ArtifactSiteNavigation {
  const ArtifactSiteMissing(this.path);
  final String path;
}

final class ArtifactSite {
  const ArtifactSite._(this.pages);

  static const entryPath = 'index.html';
  static const maxPages = 50;
  static const _maxPathLength = 512;
  static const _maxSegments = 16;
  static const _maxHrefLength = 2048;
  static final _control = RegExp('[\u0000-\u001f\u007f-\u009f]');
  static final _absolute = RegExp(r'^\s*[a-zA-Z][a-zA-Z0-9+.-]*:');
  static final _nfc = IcuNormalizer(IcuNormalizationForm.nfc);
  static final _base = Uri.parse('https://site.invalid');

  final List<ArtifactSitePage> pages;

  static ArtifactSite? parse(String text) {
    final Object? document;
    try {
      document = jsonDecode(text);
    } on FormatException {
      return null;
    }
    if (document is! Map<String, dynamic> ||
        !_exactly(document, const {'version', 'entry', 'pages'}) ||
        document['version'] != 1 ||
        document['entry'] != entryPath) {
      return null;
    }
    final rows = document['pages'];
    if (rows is! List || rows.isEmpty || rows.length > maxPages) return null;
    final pages = <ArtifactSitePage>[];
    final seen = <String>{};
    for (final row in rows) {
      if (row is! Map<String, dynamic> ||
          !_exactly(row, const {'path', 'html'})) {
        return null;
      }
      final path = row['path'];
      final html = row['html'];
      if (path is! String || html is! String || !_validPath(path)) return null;
      if (!seen.add(path.toLowerCase())) return null;
      pages.add((path: path, html: html));
    }
    return pages.any((page) => page.path == entryPath)
        ? ArtifactSite._(List.unmodifiable(pages))
        : null;
  }

  static bool _exactly(Map<String, dynamic> json, Set<String> keys) =>
      json.length == keys.length && keys.every(json.containsKey);

  static bool _validPath(String path) {
    if (path.length > _maxPathLength ||
        path.contains(r'\') ||
        _control.hasMatch(path)) {
      return false;
    }
    final segments = path.split('/');
    return segments.length <= _maxSegments &&
        segments.every((part) => part != '' && part != '.' && part != '..') &&
        segments.last.length > '.html'.length &&
        segments.last.endsWith('.html');
  }

  ArtifactSitePage? page(String spelling) {
    final path = _nfc.normalize(spelling);
    for (final page in pages) {
      if (page.path == path) return page;
    }
    final folded = path.toLowerCase();
    for (final page in pages) {
      if (page.path.toLowerCase() == folded) return page;
    }
    return null;
  }

  ArtifactSiteNavigation? navigate(String current, String href) {
    if (href.length > _maxHrefLength || _absolute.hasMatch(href)) return null;
    final Uri url;
    final List<String> segments;
    final String? fragment;
    try {
      url = _base
          .replace(pathSegments: current.split('/'))
          .resolve(href.trim());
      segments = url.path.split('/').skip(1).map(Uri.decodeComponent).toList();
      fragment = url.hasFragment && url.fragment.isNotEmpty
          ? Uri.decodeComponent(url.fragment)
          : null;
    } on FormatException {
      return ArtifactSiteMissing(href);
    } on ArgumentError {
      return ArtifactSiteMissing(href);
    }
    if (url.host.isEmpty) return ArtifactSiteMissing(href);
    if (url.origin != _base.origin) return null;
    if (segments.any((segment) => segment.contains('/'))) {
      return ArtifactSiteMissing(href);
    }
    if (segments.isEmpty) segments.add('');
    if (segments.last.isEmpty) segments.last = entryPath;
    final path = segments.join('/');
    if (!_validPath(path)) return ArtifactSiteMissing(href);
    final target = page(path);
    return target == null
        ? ArtifactSiteMissing(path)
        : ArtifactSiteTo(target.path, fragment);
  }
}
