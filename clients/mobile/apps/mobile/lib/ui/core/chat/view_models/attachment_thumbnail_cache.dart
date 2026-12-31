import 'dart:collection';
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart';

class AttachmentThumbnailCache extends ChangeNotifier {
  AttachmentThumbnailCache({
    this.maxEntries = defaultMaxEntries,
    this.maxDimension = defaultMaxDimension,
  }) : assert(maxEntries > 0),
       assert(maxDimension > 0);

  static const int defaultMaxEntries = 64;

  static const int defaultMaxDimension = 128;

  final int maxEntries;
  final int maxDimension;

  final LinkedHashMap<String, Uint8List> _thumbnails =
      LinkedHashMap<String, Uint8List>();
  int _generation = 0;
  bool _disposed = false;

  Uint8List? thumbnailFor(String attachmentId) => _thumbnails[attachmentId];

  Future<void> retain({
    required String attachmentId,
    required String mediaType,
    required Uint8List bytes,
  }) async {
    if (_disposed) return;
    if (attachmentId.isEmpty) return;
    if (!mediaType.startsWith('image/')) return;
    if (_thumbnails.containsKey(attachmentId)) return;

    final generation = _generation;
    final thumbnail = await _encodeThumbnail(bytes, maxDimension);
    if (thumbnail == null || _disposed || generation != _generation) return;
    if (_thumbnails.containsKey(attachmentId)) return;

    _thumbnails[attachmentId] = thumbnail;
    while (_thumbnails.length > maxEntries) {
      _thumbnails.remove(_thumbnails.keys.first);
    }
    notifyListeners();
  }

  void clear() {
    _generation += 1;
    if (_thumbnails.isEmpty) return;
    _thumbnails.clear();
    if (_disposed) return;
    notifyListeners();
  }

  @override
  void dispose() {
    _disposed = true;
    _generation += 1;
    _thumbnails.clear();
    super.dispose();
  }
}

Future<Uint8List?> _encodeThumbnail(Uint8List bytes, int maxDimension) async {
  if (bytes.isEmpty) return null;
  ui.ImmutableBuffer? buffer;
  ui.ImageDescriptor? descriptor;
  ui.Codec? codec;
  ui.Image? image;
  try {
    buffer = await ui.ImmutableBuffer.fromUint8List(bytes);
    descriptor = await ui.ImageDescriptor.encoded(buffer);
    final width = descriptor.width;
    final height = descriptor.height;
    if (width <= 0 || height <= 0) return null;
    final constrainWidth = width >= height;
    final longest = constrainWidth ? width : height;
    final target = longest <= maxDimension ? longest : maxDimension;
    codec = await descriptor.instantiateCodec(
      targetWidth: constrainWidth ? target : null,
      targetHeight: constrainWidth ? null : target,
    );
    final frame = await codec.getNextFrame();
    image = frame.image;
    final data = await image.toByteData(format: ui.ImageByteFormat.png);
    return data?.buffer.asUint8List();
  } catch (_) {
    return null;
  } finally {
    image?.dispose();
    codec?.dispose();
    descriptor?.dispose();
    buffer?.dispose();
  }
}
