typedef ArtifactLink = ({String id, String? page, String? fragment});

final _artifactId = RegExp(
  r'^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$',
  caseSensitive: false,
);

String artifactUrl(String id, {required String appOrigin}) =>
    '$appOrigin/share/artifacts/${Uri.encodeComponent(id)}';

ArtifactLink? artifactLink(String href, {required String appOrigin}) {
  final link = Uri.tryParse(href.trim());
  final app = Uri.tryParse(appOrigin);
  if (link == null || app == null || app.host.isEmpty) return null;
  if (link.scheme != app.scheme ||
      link.host != app.host ||
      link.port != app.port ||
      link.userInfo.isNotEmpty) {
    return null;
  }
  final segments = [...link.pathSegments];
  final fragment = Uri.decodeComponent(link.fragment);
  if (segments.isNotEmpty && segments.last.isEmpty) segments.removeLast();
  if (segments case [
    'share',
    'artifacts',
    final id,
    ...final page,
  ] when _artifactId.hasMatch(id)) {
    return (
      id: id,
      page: page.isEmpty ? null : page.join('/'),
      fragment: fragment.isEmpty ? null : fragment,
    );
  }
  return null;
}
