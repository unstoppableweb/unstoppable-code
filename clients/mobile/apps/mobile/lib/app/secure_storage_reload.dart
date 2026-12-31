import 'dart:io';

import 'package:flutter/services.dart';

const _secureStorage = MethodChannel(
  'com.unstoppabledomains.canopy/secure_storage',
);

Future<void> reloadSecureStorage() async {
  if (Platform.isAndroid) await _secureStorage.invokeMethod<void>('reload');
}
