import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:http/http.dart' as http;
import 'package:mobile/data/services/read_deadline.dart';
import 'package:mobile/ui/core/artifacts/artifact_tap_gate.dart';
import 'package:mobile/ui/core/artifacts/image_pixels.dart';
import 'package:mobile/ui/core/widgets/message_markdown_image.dart';

final class ArtifactImages {
  const ArtifactImages({required this.client, required this.appOrigin});

  final http.Client client;
  final String appOrigin;

  static const maxBytes = 10 * 1024 * 1024;
  static const maxPixels = 24 * 1000 * 1000;
  static const maxPerArtifact = 100;
  static const maxBytesPerArtifact = 40 * 1024 * 1024;
  static const maxPixelsPerArtifact = 64 * 1000 * 1000;

  Uri? allowed(String source) {
    final url = artifactExternalLink(source, appOrigin: appOrigin);
    if (url == null || !url.isScheme('https')) return null;
    final labels = Uri.parse(appOrigin).host.toLowerCase().split('.');
    final site = labels.skip(labels.length > 2 ? labels.length - 2 : 0);
    return '.${artifactLinkHost(url)}'.endsWith('.${site.join('.')}')
        ? null
        : url;
  }

  ArtifactImageReader forArtifact() => ArtifactImageReader._(this);
}

final class ArtifactImageReader {
  ArtifactImageReader._(this._images);

  static const _maxRedirects = 5;
  static const _timeout = Duration(seconds: 20);

  final ArtifactImages _images;
  final _closed = Completer<void>();
  int _count = ArtifactImages.maxPerArtifact;
  int _bytes = ArtifactImages.maxBytesPerArtifact;
  int _pixels = ArtifactImages.maxPixelsPerArtifact;

  void close() {
    if (!_closed.isCompleted) _closed.complete();
  }

  void _checkOpen() {
    if (_closed.isCompleted) throw MessageImageFailure.unavailable;
  }

  Future<Uint8List> read(String source) async {
    if (_count <= 0) throw MessageImageFailure.tooLarge;
    _count--;
    final Uint8List bytes;
    try {
      bytes = await withReadDeadline(
        _timeout,
        (expired) => _load(source, Future.any([expired, _closed.future])),
      );
    } on IOException {
      throw MessageImageFailure.unavailable;
    } on http.ClientException {
      throw MessageImageFailure.unavailable;
    } on TimeoutException {
      throw MessageImageFailure.unavailable;
    }
    _checkOpen();
    final int pixels;
    try {
      pixels = await imagePixels(bytes);
    } on Exception {
      throw MessageImageFailure.unsupported;
    }
    if (pixels > ArtifactImages.maxPixels || pixels > _pixels) {
      throw MessageImageFailure.tooLarge;
    }
    _pixels -= pixels;
    return bytes;
  }

  Future<Uint8List> _load(String source, Future<void> stopped) async {
    var next = source;
    for (var hop = 0; hop <= _maxRedirects; hop++) {
      _checkOpen();
      final url = _images.allowed(next);
      if (url == null) throw MessageImageFailure.unsupported;
      final response = await _images.client.send(
        http.AbortableRequest('GET', url, abortTrigger: stopped)
          ..followRedirects = false,
      );
      if (response.headers['location'] case final location?
          when response.statusCode >= 300 && response.statusCode < 400) {
        await _discard(response);
        next = '${url.resolve(location)}';
        continue;
      }
      if (response.statusCode != 200) {
        await _discard(response);
        throw MessageImageFailure.notFound;
      }
      final type = response.headers['content-type'] ?? '';
      if (!type.startsWith('image/') || type.startsWith('image/svg')) {
        await _discard(response);
        throw MessageImageFailure.unsupported;
      }
      final bytes = BytesBuilder(copy: false);
      await for (final chunk in response.stream) {
        bytes.add(chunk);
        _bytes -= chunk.length;
        if (bytes.length > ArtifactImages.maxBytes || _bytes < 0) {
          throw MessageImageFailure.tooLarge;
        }
      }
      return bytes.takeBytes();
    }
    throw MessageImageFailure.unavailable;
  }

  Future<void> _discard(http.StreamedResponse response) =>
      response.stream.listen(null).cancel();
}
