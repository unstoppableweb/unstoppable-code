import 'package:flutter/services.dart';

abstract interface class DownloadsPlatform {
  Future<String> save({
    required String path,
    required String name,
    required String mimeType,
  });

  Future<bool> open({required String saved, required String mimeType});

  Future<bool> openFile({required String path, required String mimeType});

  Future<void> closeFile({required String path});
}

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

  @override
  Future<bool> openFile({
    required String path,
    required String mimeType,
  }) async =>
      await _channel.invokeMethod<bool>('openFile', {
        'path': path,
        'mimeType': mimeType,
      }) ??
      false;

  @override
  Future<void> closeFile({required String path}) =>
      _channel.invokeMethod<void>('closeFile', {'path': path});
}
