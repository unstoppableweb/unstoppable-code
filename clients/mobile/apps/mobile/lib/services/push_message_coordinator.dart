import 'dart:async';

import 'package:flutter/foundation.dart';

import '../data/services/push_messaging.dart';

final class PushMessageCoordinator {
  PushMessageCoordinator({required this.messaging});

  final PushMessaging messaging;

  final ValueNotifier<PushMessage?> pendingTap = ValueNotifier<PushMessage?>(
    null,
  );

  StreamSubscription<PushMessage>? _openedSubscription;
  bool _started = false;
  int _generation = 0;

  Future<void> start() async {
    if (_started) return;
    _started = true;
    final generation = ++_generation;
    try {
      _openedSubscription = messaging.onNotificationOpened.listen((message) {
        if (_started && _generation == generation) {
          requestOpen(message);
        }
      });
      final initial = await messaging.getInitialMessage();
      if (_started &&
          _generation == generation &&
          initial != null &&
          pendingTap.value == null) {
        pendingTap.value = initial;
      }
    } catch (_) {}
  }

  void requestOpen(PushMessage message) {
    if (!_started) return;
    pendingTap.value = message;
  }

  void clearPendingTap() {
    pendingTap.value = null;
  }

  Future<void> stop() async {
    if (!_started && _openedSubscription == null) {
      clearPendingTap();
      return;
    }
    _started = false;
    _generation++;
    final openedSubscription = _openedSubscription;
    _openedSubscription = null;
    clearPendingTap();
    try {
      await openedSubscription?.cancel();
    } catch (_) {}
  }

  Future<void> dispose() async {
    await stop();
    pendingTap.dispose();
  }
}
