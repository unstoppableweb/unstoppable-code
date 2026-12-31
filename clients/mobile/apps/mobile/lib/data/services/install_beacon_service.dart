import 'dart:convert';
import 'dart:io' show Platform;

import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

enum InstallBeaconPlatform {
  ios('ios'),
  android('android');

  const InstallBeaconPlatform(this.wire);

  final String wire;
}

abstract interface class InstallBeaconMarkerStore {
  Future<bool> hasReported();

  Future<void> markReported();
}

final class SharedPreferencesInstallBeaconMarkerStore
    implements InstallBeaconMarkerStore {
  @override
  Future<bool> hasReported() async {
    final prefs = await SharedPreferences.getInstance();
    return prefs.getBool(InstallBeaconService.preferenceKey) ?? false;
  }

  @override
  Future<void> markReported() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(InstallBeaconService.preferenceKey, true);
  }
}

final class AndroidNoBackupInstallBeaconMarkerStore
    implements InstallBeaconMarkerStore {
  static const MethodChannel _channel = MethodChannel(
    'com.unstoppabledomains.canopy/install_beacon',
  );

  @override
  Future<bool> hasReported() async =>
      await _channel.invokeMethod<bool>('hasReported') ?? false;

  @override
  Future<void> markReported() => _channel.invokeMethod<void>('markReported');
}

final class InstallBeaconService {
  InstallBeaconService({
    required this.baseUrlProvider,
    http.Client? httpClient,
    this.platformOverride,
    InstallBeaconMarkerStore? markerStore,
  }) : _client = httpClient ?? http.Client(),
       _markerStore =
           markerStore ??
           (Platform.isAndroid
               ? AndroidNoBackupInstallBeaconMarkerStore()
               : SharedPreferencesInstallBeaconMarkerStore());

  static const String preferenceKey = 'mobile.install_beacon_reported_v1';

  static const String path = '/api/download/track';

  static const String source = 'app-first-launch';

  static const Duration timeout = Duration(seconds: 5);

  final String Function() baseUrlProvider;
  final http.Client _client;
  final InstallBeaconMarkerStore _markerStore;

  final InstallBeaconPlatform? platformOverride;

  InstallBeaconPlatform? get _platform {
    final override = platformOverride;
    if (override != null) return override;
    if (Platform.isIOS) return InstallBeaconPlatform.ios;
    if (Platform.isAndroid) return InstallBeaconPlatform.android;
    return null;
  }

  Future<bool> isFirstLaunch() async {
    if (_platform == null) {
      throw StateError('Install beacon is unsupported on this platform');
    }
    return !await _markerStore.hasReported();
  }

  Future<void> reportFirstLaunchIfNeeded() async {
    try {
      final platform = _platform;
      if (platform == null) return;

      if (await _markerStore.hasReported()) return;

      final baseUrl = baseUrlProvider().trim();
      if (baseUrl.isEmpty) return;
      final baseUri = Uri.tryParse(baseUrl);
      if (baseUri == null || !baseUri.hasScheme || baseUri.host.isEmpty) return;
      final uri = baseUri.resolve(path);

      final response = await _client
          .post(
            uri,
            headers: const {'Content-Type': 'application/json'},
            body: jsonEncode({'platform': platform.wire, 'source': source}),
          )
          .timeout(timeout);

      if (response.statusCode >= 200 && response.statusCode < 300) {
        await _markerStore.markReported();
      }
    } catch (_) {}
  }
}
