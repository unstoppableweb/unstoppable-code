import 'dart:io';

import 'package:flutter/services.dart';

/// One event each time the device's default network becomes a different
/// available network, such as Wi-Fi coming back or a switch to mobile data.
/// Sent by `NetworkChangesBridge` on Android. Other platforms send none.
Stream<void> networkChanges() {
  if (!Platform.isAndroid) return const Stream.empty();
  return const EventChannel(
    'com.unstoppabledomains.canopy/network_changes',
  ).receiveBroadcastStream().map((_) {});
}
