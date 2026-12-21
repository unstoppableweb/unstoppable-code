import 'package:flutter/services.dart';

/// Where the phone keeps downloaded files, and how it opens them.
///
/// Android saves to the shared Downloads folder (an app folder before
/// Android 10) and opens the file in the app the phone uses for its type.
/// iOS has no shared Downloads folder: files go to the app's folder in the
/// Files app and open in a preview whose share button offers Open in.
abstract interface class DownloadsPlatform {
  /// Moves or copies the finished download at [path] to Downloads as
  /// [name], and answers a handle for [open]. The phone may rename it when
  /// [name] is taken.
  Future<String> save({
    required String path,
    required String name,
    required String mimeType,
  });

  /// Opens a saved download. False when no app on the phone opens it.
  Future<bool> open({required String saved, required String mimeType});
}

/// `com.unstoppabledomains.canopy/downloads`, served by `DownloadsBridge`
/// on Android and `DownloadsChannel` on iOS.
final class MethodChannelDownloadsPlatform implements DownloadsPlatform {
  const MethodChannelDownloadsPlatform();

  static const _channel = MethodChannel(
    'com.unstoppabledomains.canopy/downloads',
  );

  @override
  Future<String> save({
    required String path,
    required String name,
    required String mimeType,
  }) async {
    final saved = await _channel.invokeMethod<String>('save', {
      'path': path,
      'name': name,
      'mimeType': mimeType,
    });
    if (saved == null) {
      throw PlatformException(code: 'SAVE_FAILED', message: 'Nothing saved.');
    }
    return saved;
  }

  @override
  Future<bool> open({required String saved, required String mimeType}) async =>
      await _channel.invokeMethod<bool>('open', {
        'saved': saved,
        'mimeType': mimeType,
      }) ??
      false;
}
