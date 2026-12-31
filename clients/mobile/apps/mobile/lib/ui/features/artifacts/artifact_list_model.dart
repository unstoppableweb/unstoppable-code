import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/shared_artifact.dart';

typedef ReportArtifactError = void Function(Object error, StackTrace stack);

class ArtifactListModel extends ChangeNotifier {
  ArtifactListModel({required this.view});

  final SharedArtifactView view;

  SharedArtifactSource? _source;
  List<SharedArtifact>? _artifacts;
  String? _cursor;
  SharedArtifactProblem? _problem;
  SharedArtifactProblem? _moreProblem;
  Future<void>? _refreshing;
  bool _loadingMore = false;
  bool _moreWanted = false;
  int _generation = 0;
  bool _disposed = false;

  List<SharedArtifact>? get artifacts => _artifacts;
  SharedArtifactProblem? get problem => _problem;
  SharedArtifactProblem? get moreProblem => _moreProblem;
  bool get hasMore => _cursor != null;

  set source(SharedArtifactSource? source) {
    _source = source;
    _generation++;
    _refreshing = null;
    _loadingMore = false;
    _moreWanted = false;
  }

  Future<void> refresh() {
    final source = _source;
    if (source == null) return Future.value();
    if (_refreshing case final running?) return running;
    final generation = ++_generation;
    return _refreshing = _refresh(source, generation).whenComplete(() {
      if (generation != _generation) return;
      _refreshing = null;
      if (_moreWanted && !_disposed) unawaited(more());
    });
  }

  Future<void> _refresh(SharedArtifactSource source, int generation) async {
    _moreWanted = _loadingMore;
    _loadingMore = false;
    try {
      final page = await source.list(view);
      if (_disposed || generation != _generation) return;
      _artifacts = page.artifacts;
      _cursor = page.nextCursor;
      _problem = null;
      _moreProblem = null;
    } on SharedArtifactException catch (error) {
      if (_disposed) return;
      if (generation != _generation && !error.problem.endsSession) return;
      _problem = error.problem;
      if (_moreWanted) _moreProblem = error.problem;
    }
    notifyListeners();
  }

  Future<void> more({bool retry = false}) async {
    final source = _source;
    final cursor = _cursor;
    if (source == null || cursor == null || _loadingMore) return;
    if (_moreProblem != null && !retry) return;
    if (_refreshing != null) {
      _moreWanted = true;
      return;
    }
    final generation = _generation;
    _loadingMore = true;
    if (_moreProblem != null) {
      _moreProblem = null;
      notifyListeners();
    }
    try {
      final page = await source.list(view, cursor: cursor);
      if (_disposed || generation != _generation) return;
      final known = {for (final artifact in _artifacts ?? []) artifact.id};
      _artifacts = [
        ...?_artifacts,
        for (final artifact in page.artifacts)
          if (known.add(artifact.id)) artifact,
      ];
      _cursor = page.nextCursor;
    } on SharedArtifactException catch (error) {
      if (_disposed) return;
      if (generation != _generation && !error.problem.endsSession) return;
      _moreProblem = error.problem;
    }
    _loadingMore = false;
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

class ArtifactPosters {
  ArtifactPosters({required this.report, required this.onRefused});

  static const _kept = 40;

  final ReportArtifactError report;
  final VoidCallback onRefused;
  final _reported = <String>{};
  final _posters = <String, Future<Uint8List?>>{};
  final _loading = <String>{};
  SharedArtifactSource? _source;

  set source(SharedArtifactSource? source) {
    _source = source;
    _loading
      ..forEach(_posters.remove)
      ..clear();
  }

  Future<Uint8List?>? of(SharedArtifact artifact) {
    final sha256 = artifact.revision?.posterSha256;
    if (sha256 == null) return null;
    final key = '${artifact.id}/$sha256';
    final source = _source;
    final poster =
        _posters.remove(key) ??
        (source == null ? null : _load(source, key, artifact));
    if (poster == null) return null;
    _posters[key] = poster;
    if (_posters.length > _kept) _posters.remove(_posters.keys.first);
    return poster;
  }

  Future<Uint8List?> _load(
    SharedArtifactSource source,
    String key,
    SharedArtifact artifact,
  ) async {
    _loading.add(key);
    try {
      final bytes = await source.poster(artifact);
      if (source == _source) _loading.remove(key);
      return bytes;
    } on SharedArtifactException catch (error, stack) {
      if (source != _source) return null;
      _loading.remove(key);
      _posters.remove(key);
      if (_reported.add(key)) report(error, stack);
      if (error.problem.endsSession) onRefused();
      return null;
    }
  }
}
