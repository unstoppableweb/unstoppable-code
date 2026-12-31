import 'dart:io';

import 'package:flutter/services.dart';

Stream<void> networkChanges() {
  if (!Platform.isAndroid) return const Stream.empty();
  return const EventChannel(
    'com.unstoppabledomains.canopy/network_changes',
  ).receiveBroadcastStream().map((_) {});
}
