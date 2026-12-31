import 'package:firebase_core/firebase_core.dart';
import 'package:flutter/foundation.dart';
import 'package:mobile/services/crash_reporting.dart';

void Function(Object error, StackTrace stack) handledErrorReporter({
  required bool Function() isEnabled,
}) => (error, stack) {
  debugPrint('Handled error: $error');
  if (Firebase.apps.isEmpty) return;
  GatedCrashReporter(
    FirebaseCrashReporter(),
    isEnabled: isEnabled,
  ).recordError(error, stack, fatal: false);
};
