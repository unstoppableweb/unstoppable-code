import 'dart:async';
import 'dart:typed_data';
import 'dart:ui' as ui;

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:http/http.dart' as http;

/// The most bytes a Bot picture may take. The cloud stores a 128 px PNG
/// (`bot-avatar-image.ts`), far under this.
const int botPictureMaxBytes = 512 * 1024;

/// How long a Bot picture's whole download may take before it fails.
const Duration botPictureTimeout = Duration(seconds: 15);

/// The widest or tallest picture decoded at all, whatever size it is drawn.
const int botPictureMaxDimension = 2048;

/// Fetches a Bot picture's bytes; throws when it can't.
typedef BotPictureFetch = Future<Uint8List> Function(Uri url);

/// A Bot picture's URL as the core checked it (`bot_image_url`), checked
/// again here: https with a host and no user info. Null otherwise.
Uri? botPictureUri(String url) {
  final uri = Uri.tryParse(url);
  if (uri == null ||
      uri.scheme != 'https' ||
      uri.host.isEmpty ||
      uri.userInfo.isNotEmpty) {
    return null;
  }
  return uri;
}

/// A plain GET: no cookies, credentials or other headers, so the URL's host
/// learns nothing about the person. Refuses anything but an image within
/// [botPictureMaxBytes].
Future<Uint8List> fetchBotPicture(Uri url) async {
  final client = http.Client();
  try {
    return await _download(client, url).timeout(botPictureTimeout);
  } finally {
    client.close();
  }
}

Future<Uint8List> _download(http.Client client, Uri url) async {
  final response = await client.send(
    http.Request('GET', url)..followRedirects = false,
  );
  final type = response.headers['content-type'] ?? '';
  if (response.statusCode != 200 ||
      !(type.startsWith('image/png') || type.startsWith('image/webp')) ||
      (response.contentLength ?? 0) > botPictureMaxBytes) {
    throw StateError('Bot picture unavailable (${response.statusCode})');
  }
  final bytes = BytesBuilder(copy: false);
  await for (final chunk in response.stream) {
    bytes.add(chunk);
    if (bytes.length > botPictureMaxBytes) {
      throw StateError('Bot picture too large');
    }
  }
  return bytes.takeBytes();
}

/// A Bot picture at an https URL, decoded no larger than [maxSide] physical
/// pixels. Images compare by URL and size, so Flutter's image cache keeps
/// one decode per picture and size, and a rebuild never downloads again. A
/// failed load leaves the cache, as [NetworkImage]'s does, so the next time
/// the picture is drawn it tries again.
@immutable
class BotPictureImage extends ImageProvider<BotPictureImage> {
  const BotPictureImage(
    this.url, {
    required this.maxSide,
    this.fetch = fetchBotPicture,
  });

  final Uri url;
  final int maxSide;
  final BotPictureFetch fetch;

  @override
  Future<BotPictureImage> obtainKey(ImageConfiguration configuration) =>
      SynchronousFuture(this);

  @override
  ImageStreamCompleter loadImage(
    BotPictureImage key,
    ImageDecoderCallback decode,
  ) => OneFrameImageStreamCompleter(_load(key, decode));

  Future<ImageInfo> _load(
    BotPictureImage key,
    ImageDecoderCallback decode,
  ) async {
    try {
      final bytes = await key.fetch(key.url);
      final buffer = await ui.ImmutableBuffer.fromUint8List(bytes);
      final descriptor = await ui.ImageDescriptor.encoded(buffer);
      buffer.dispose();
      try {
        final (width, height) = (descriptor.width, descriptor.height);
        if (width > botPictureMaxDimension || height > botPictureMaxDimension) {
          throw StateError('Bot picture too large');
        }
        final scale = key.maxSide / (width > height ? width : height);
        final codec = await descriptor.instantiateCodec(
          targetWidth: scale < 1 ? (width * scale).ceil() : null,
          targetHeight: scale < 1 ? (height * scale).ceil() : null,
        );
        try {
          final frame = await codec.getNextFrame();
          return ImageInfo(image: frame.image);
        } finally {
          codec.dispose();
        }
      } finally {
        descriptor.dispose();
      }
    } catch (_) {
      scheduleMicrotask(() => PaintingBinding.instance.imageCache.evict(key));
      rethrow;
    }
  }

  @override
  bool operator ==(Object other) =>
      other is BotPictureImage && other.url == url && other.maxSide == maxSide;

  @override
  int get hashCode => Object.hash(url, maxSide);
}

/// A Bot's picture in a [size] circle, from the cloud URL the computer sent
/// (CAN-10020). [fallback] shows while it loads, and stays when the URL is
/// unusable or the picture can't be fetched or decoded (offline, removed,
/// refused), so the Bot's own mark is never a broken image.
class BotPicture extends StatelessWidget {
  const BotPicture({
    super.key,
    required this.url,
    required this.size,
    required this.fallback,
    this.fetch = fetchBotPicture,
  });

  final String url;
  final double size;
  final Widget fallback;
  final BotPictureFetch fetch;

  @override
  Widget build(BuildContext context) {
    final uri = botPictureUri(url);
    if (uri == null) return fallback;
    final ratio = MediaQuery.maybeDevicePixelRatioOf(context) ?? 1;
    final image = BotPictureImage(
      uri,
      maxSide: (size * ratio).ceil().clamp(1, 512),
      fetch: fetch,
    );
    return ExcludeSemantics(
      child: SizedBox.square(
        dimension: size,
        child: Image(
          image: image,
          width: size,
          height: size,
          fit: BoxFit.cover,
          gaplessPlayback: true,
          frameBuilder: (_, child, frame, _) =>
              frame == null ? fallback : ClipOval(child: child),
          errorBuilder: (_, _, _) => fallback,
        ),
      ),
    );
  }
}
