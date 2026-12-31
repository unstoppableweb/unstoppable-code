import 'dart:async';
import 'dart:collection';
import 'dart:io';
import 'dart:isolate';
import 'dart:typed_data';

import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;
import 'package:mobile/data/models/shared_artifact.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/data/services/read_deadline.dart';

final class SharedArtifactsApiService implements SharedArtifactSource {
  SharedArtifactsApiService({required this.apiClient}) : _parent = null;

  SharedArtifactsApiService._view(SharedArtifactsApiService parent)
    : apiClient = parent.apiClient,
      _parent = parent,
      _closed = parent._closed;

  final ApiClient apiClient;
  final SharedArtifactsApiService? _parent;
  final _views = <SharedArtifactsApiService>{};
  final _reads = <Completer<void>>{};
  final _posterTurns = Queue<Completer<void>>();
  int _posterReads = 0;
  bool _closed = false;

  static const maxContentBytes = 8 * 1024 * 1024;
  static const maxPosterBytes = 512 * 1024;
  static const maxPosterReads = 2;
  static const maxRetryAfter = Duration(seconds: 5);
  static const readTimeout = Duration(seconds: 20);
  static const contentTimeout = Duration(minutes: 2);
  static const _root = '/api/v1/mobile-artifacts';

  @override
  Future<bool> available() => _guard((expired) async {
    final json = await _json('$_root/availability', expired);
    return json['enabled'] == true;
  });

  @override
  Future<SharedArtifactPage> list(SharedArtifactView view, {String? cursor}) =>
      _guard((expired) async {
        final json = await _json(
          _root,
          expired,
          query: {'view': view.name, 'cursor': ?cursor},
        );
        final rows = json['artifacts'];
        final next = json['nextCursor'];
        if (rows is! List) {
          throw const SharedArtifactException(SharedArtifactProblem.failed);
        }
        return (
          artifacts: rows.map(SharedArtifact.fromJson).nonNulls.toList(),
          nextCursor: next is String ? next : null,
        );
      });

  @override
  Future<SharedArtifact> artifact(String id) => _guard((expired) async {
    final json = await _json(_path(id), expired);
    return SharedArtifact.fromJson(json) ??
        (throw const SharedArtifactException(SharedArtifactProblem.failed));
  });

  @override
  Future<Uint8List> content(SharedArtifact artifact) {
    final revision = artifact.revision;
    if (revision == null) {
      throw const SharedArtifactException(SharedArtifactProblem.failed);
    }
    if (revision.byteLength > maxContentBytes) {
      throw const SharedArtifactException(SharedArtifactProblem.tooLarge);
    }
    return _bytes(
      '${_path(artifact.id)}/content',
      sha256: revision.sha256,
      maxBytes: maxContentBytes,
      byteLength: revision.byteLength,
    );
  }

  @override
  Future<Uint8List> poster(SharedArtifact artifact) async {
    final sha256 = artifact.revision?.posterSha256;
    if (sha256 == null) {
      throw const SharedArtifactException(SharedArtifactProblem.failed);
    }
    if (_posterReads < maxPosterReads) {
      _posterReads++;
    } else {
      final turn = Completer<void>();
      _posterTurns.add(turn);
      await turn.future;
    }
    try {
      return await _bytes(
        '${_path(artifact.id)}/poster',
        sha256: sha256,
        maxBytes: maxPosterBytes,
      );
    } finally {
      if (_posterTurns.isEmpty) {
        _posterReads--;
      } else {
        _posterTurns.removeFirst().complete();
      }
    }
  }

  @override
  SharedArtifactSource forView() {
    final view = SharedArtifactsApiService._view(this);
    if (!_closed) _views.add(view);
    return view;
  }

  @override
  void close() {
    _closed = true;
    _parent?._views.remove(this);
    for (final view in _views.toList()) {
      view.close();
    }
    for (final ended in _reads) {
      ended.complete();
    }
    _reads.clear();
  }

  static String _path(String id) => '$_root/${Uri.encodeComponent(id)}';

  Future<Map<String, dynamic>> _json(
    String path,
    Future<void> expired, {
    Map<String, String>? query,
  }) => apiClient.getJson(
    path,
    query: query,
    abort: expired,
    maxRetryAfter: maxRetryAfter,
  );

  Future<Uint8List> _bytes(
    String path, {
    required String sha256,
    required int maxBytes,
    int? byteLength,
  }) => _guard(
    within: contentTimeout,
    (expired) => apiClient.getDecoded(
      path,
      abort: expired,
      maxRetryAfter: maxRetryAfter,
      decode: (http.Response response) async {
        final bytes = response.bodyBytes;
        if (bytes.length > maxBytes) {
          throw const SharedArtifactException(SharedArtifactProblem.tooLarge);
        }
        if ((byteLength != null && bytes.length != byteLength) ||
            await _digest(bytes) != sha256) {
          throw const SharedArtifactException(SharedArtifactProblem.changed);
        }
        return bytes;
      },
    ),
  );

  static Future<String> _digest(Uint8List bytes) =>
      Isolate.run(() => sha256.convert(bytes).toString());

  Future<T> _guard<T>(
    Future<T> Function(Future<void> expired) read, {
    Duration within = readTimeout,
  }) async {
    if (_closed) {
      throw const SharedArtifactException(SharedArtifactProblem.signedOut);
    }
    final ended = Completer<void>();
    _reads.add(ended);
    try {
      return await withReadDeadline(
        within,
        (expired) => read(Future.any([expired, ended.future])),
      );
    } on ApiException catch (error) {
      throw SharedArtifactException(switch (error.statusCode) {
        401 || 403 => SharedArtifactProblem.signedOut,
        404 when error.body.contains('mobile_artifacts_unavailable') =>
          SharedArtifactProblem.turnedOff,
        404 => SharedArtifactProblem.noAccess,
        413 => SharedArtifactProblem.tooLarge,
        _ => SharedArtifactProblem.failed,
      });
    } on IOException {
      throw const SharedArtifactException(SharedArtifactProblem.offline);
    } on http.ClientException {
      throw const SharedArtifactException(SharedArtifactProblem.offline);
    } on TimeoutException {
      throw const SharedArtifactException(SharedArtifactProblem.offline);
    } on FormatException {
      throw const SharedArtifactException(SharedArtifactProblem.failed);
    } finally {
      _reads.remove(ended);
    }
  }
}
