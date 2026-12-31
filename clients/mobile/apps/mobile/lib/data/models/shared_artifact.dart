import 'package:flutter/foundation.dart';

enum SharedArtifactKind { html, markdown, image, pdf, site, live }

enum SharedArtifactScope { private, team, organization }

@immutable
final class SharedArtifactRevision {
  const SharedArtifactRevision({
    required this.sha256,
    required this.byteLength,
    required this.mediaType,
    this.posterSha256,
    this.pageCount,
  });

  final String sha256;
  final int byteLength;
  final String mediaType;
  final String? posterSha256;
  final int? pageCount;

  static SharedArtifactRevision? fromJson(Object? json) => switch (json) {
    {
      'sha256': final String sha256,
      'byteLength': final int byteLength,
      'mediaType': final String mediaType,
    } =>
      SharedArtifactRevision(
        sha256: sha256,
        byteLength: byteLength,
        mediaType: mediaType,
        posterSha256: switch (json) {
          {'poster': {'sha256': final String poster}} => poster,
          _ => null,
        },
        pageCount: switch (json) {
          {'pageCount': final int pages} => pages,
          _ => null,
        },
      ),
    _ => null,
  };
}

@immutable
final class SharedArtifact {
  const SharedArtifact({
    required this.id,
    required this.title,
    required this.kind,
    required this.scope,
    required this.updatedAt,
    this.ownerName,
    this.authorName,
    this.public = false,
    this.takenDown = false,
    this.revision,
    this.connected = false,
  });

  final String id;
  final String title;
  final SharedArtifactKind kind;
  final SharedArtifactScope scope;
  final DateTime updatedAt;
  final String? ownerName;
  final String? authorName;
  final bool public;
  final bool takenDown;
  final SharedArtifactRevision? revision;
  final bool connected;

  static SharedArtifact? fromJson(Object? json) {
    if (json is! Map<String, dynamic>) return null;
    if (json case {
      'id': final String id,
      'title': final String title,
      'kind': final String kindName,
      'shareScope': final String scopeName,
      'updatedAt': final String updated,
    }) {
      final kind = SharedArtifactKind.values.asNameMap()[kindName];
      final scope = SharedArtifactScope.values.asNameMap()[scopeName];
      final updatedAt = DateTime.tryParse(updated);
      final revision = SharedArtifactRevision.fromJson(json['latestRevision']);
      if (kind == null || scope == null || updatedAt == null) return null;
      if (kind != SharedArtifactKind.live && revision == null) return null;
      return SharedArtifact(
        id: id,
        title: title,
        kind: kind,
        scope: scope,
        updatedAt: updatedAt,
        ownerName: _name(json['owner']),
        authorName: _name(json['createdBy']) ?? _name(json['owner']),
        public:
            json['takedown'] == null &&
            json['publicSharingAllowed'] == true &&
            switch (json['public']) {
              {'enabled': true} => true,
              _ => false,
            },
        takenDown: json['takedown'] != null,
        revision: revision,
        connected: switch (json['live']) {
          {'connected': true} => true,
          _ => false,
        },
      );
    }
    return null;
  }

  static String? _name(Object? json) => switch (json) {
    {'name': final String name} when name.trim().isNotEmpty => name.trim(),
    _ => null,
  };
}

enum SharedArtifactView { mine, sharedWithMe }

typedef SharedArtifactPage = ({
  List<SharedArtifact> artifacts,
  String? nextCursor,
});

enum SharedArtifactProblem {
  offline,
  signedOut,
  noAccess,
  turnedOff,
  changed,
  tooLarge,
  failed;

  bool get endsSession => this == signedOut || this == turnedOff;
}

final class SharedArtifactException implements Exception {
  const SharedArtifactException(this.problem);

  final SharedArtifactProblem problem;

  @override
  String toString() => 'SharedArtifactException(${problem.name})';
}

abstract interface class SharedArtifactSource {
  Future<bool> available();

  Future<SharedArtifactPage> list(SharedArtifactView view, {String? cursor});

  Future<SharedArtifact> artifact(String id);

  Future<Uint8List> content(SharedArtifact artifact);

  Future<Uint8List> poster(SharedArtifact artifact);

  SharedArtifactSource forView();

  void close();
}
