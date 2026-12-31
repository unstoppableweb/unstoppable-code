import 'dart:async';

import 'package:mobile/data/models/device_registration.dart';
import 'package:mobile/data/repositories/device_repository.dart';
import 'package:mobile/data/services/push_messaging.dart';

final class PushService {
  PushService({
    required this.messaging,
    required this.deviceRepository,
    required this.platform,
    required this.isPushConfigured,
    this.initialTokenRetryAttempts = 3,
    this.initialTokenRetryDelay = const Duration(seconds: 1),
  });

  final PushMessaging messaging;

  final DeviceRepository deviceRepository;
  final DevicePlatform platform;

  final bool Function() isPushConfigured;
  final int initialTokenRetryAttempts;
  final Duration initialTokenRetryDelay;

  final Set<String> _registeredTokens = <String>{};
  StreamSubscription<String>? _refreshSubscription;
  Future<void> _registrationQueue = Future<void>.value();
  int _authGeneration = 0;
  bool _authenticated = false;
  bool _activating = false;

  Future<void> onAuthenticated() async {
    if (!isPushConfigured()) return;
    _authenticated = true;
    await _activate(++_authGeneration);
  }

  Future<void> onAppResumed() async {
    if (!isPushConfigured()) return;
    if (!_authenticated) return;
    if (_registeredTokens.isNotEmpty) return;
    if (_activating) return;
    await _activate(++_authGeneration);
  }

  Future<void> _activate(int generation) async {
    _activating = true;
    try {
      final status = await messaging.requestPermission();
      if (status != PushPermissionStatus.granted) return;

      await _refreshSubscription?.cancel();
      if (generation != _authGeneration || !isPushConfigured()) return;
      _refreshSubscription = messaging.onTokenRefresh.listen(
        (token) => _onTokenRefresh(token, generation),
      );

      final token = await _getInitialToken();
      if (token != null) {
        if (generation != _authGeneration || !isPushConfigured()) {
          await messaging.deleteToken();
          return;
        }
        await _registerSafely(token, generation);
      }
    } catch (_) {
    } finally {
      _activating = false;
    }
  }

  Future<void> onSignedOut(String? _) async {
    try {
      _authenticated = false;
      _authGeneration++;
      await _refreshSubscription?.cancel();
      _refreshSubscription = null;

      final tokens = Set<String>.of(_registeredTokens);
      _registeredTokens.clear();

      try {
        await messaging.deleteToken();
      } catch (_) {}

      await _registrationQueue;

      if (isPushConfigured()) {
        for (final token in tokens) {
          try {
            await deviceRepository.unregister(token: token);
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  Future<void> dispose() async {
    try {
      await _refreshSubscription?.cancel();
      _refreshSubscription = null;
    } catch (_) {}
  }

  Future<String?> _getInitialToken() async {
    final attempts = platform == DevicePlatform.ios
        ? initialTokenRetryAttempts + 1
        : 1;
    for (var attempt = 0; attempt < attempts; attempt++) {
      try {
        return await messaging.getToken();
      } catch (_) {
        if (attempt == attempts - 1) rethrow;
        await Future<void>.delayed(initialTokenRetryDelay);
      }
    }
    return null;
  }

  void _onTokenRefresh(String token, int generation) {
    unawaited(_registerSafely(token, generation));
  }

  Future<void> _registerSafely(String token, int generation) async {
    final registration = _registrationQueue.then(
      (_) => _register(token, generation),
    );
    _registrationQueue = registration.catchError((_) {});

    try {
      await registration;
    } catch (_) {}
  }

  Future<void> _register(String token, int generation) async {
    if (generation != _authGeneration || !isPushConfigured()) return;
    await deviceRepository.register(token: token, platform: platform);

    if (generation != _authGeneration || !isPushConfigured()) {
      if (isPushConfigured()) {
        await deviceRepository.unregister(token: token);
      }
      return;
    }

    final replacedTokens = Set<String>.of(_registeredTokens)..remove(token);
    _registeredTokens.add(token);
    if (!isPushConfigured()) return;
    for (final replacedToken in replacedTokens) {
      await deviceRepository.unregister(token: replacedToken);
      _registeredTokens.remove(replacedToken);
    }
  }
}
