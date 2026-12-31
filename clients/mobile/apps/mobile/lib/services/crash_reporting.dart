import 'dart:async';

import 'package:firebase_crashlytics/firebase_crashlytics.dart';
import 'package:flutter/foundation.dart';

abstract interface class CrashReporter {
  void recordFlutterError(FlutterErrorDetails details);

  void recordError(Object error, StackTrace? stack, {required bool fatal});
}

final class FirebaseCrashReporter implements CrashReporter {
  FirebaseCrashReporter({FirebaseCrashlytics? crashlytics})
    : _crashlytics = crashlytics ?? FirebaseCrashlytics.instance;

  final FirebaseCrashlytics _crashlytics;

  @override
  void recordFlutterError(FlutterErrorDetails details) {
    final information = details.informationCollector?.call() ?? const [];
    unawaited(
      _crashlytics.recordError(
        details.exceptionAsString(),
        details.stack,
        reason: details.context
            ?.toStringDeep(minLevel: DiagnosticLevel.info)
            .trim(),
        information: information,
        printDetails: false,
        fatal: true,
      ),
    );
  }

  @override
  void recordError(Object error, StackTrace? stack, {required bool fatal}) {
    unawaited(_crashlytics.recordError(error, stack, fatal: fatal));
  }
}

final class GatedCrashReporter implements CrashReporter {
  GatedCrashReporter(this._inner, {required this._isEnabled});

  final CrashReporter _inner;
  final bool Function() _isEnabled;

  @override
  void recordFlutterError(FlutterErrorDetails details) {
    if (!_isEnabled()) return;
    _inner.recordFlutterError(details);
  }

  @override
  void recordError(Object error, StackTrace? stack, {required bool fatal}) {
    if (!_isEnabled()) return;
    _inner.recordError(error, stack, fatal: fatal);
  }
}

void installCrashHandlers({required CrashReporter reporter}) {
  final previousFlutterOnError = FlutterError.onError;
  FlutterError.onError = (FlutterErrorDetails details) {
    reporter.recordFlutterError(details);
    previousFlutterOnError?.call(details);
  };

  final previousPlatformOnError = PlatformDispatcher.instance.onError;
  PlatformDispatcher.instance.onError = (Object error, StackTrace stack) {
    reporter.recordError(error, stack, fatal: true);
    previousPlatformOnError?.call(error, stack);
    return true;
  };
}

final class FakeCrashReporter implements CrashReporter {
  final List<FlutterErrorDetails> flutterErrors = <FlutterErrorDetails>[];

  final List<RecordedCrashError> errors = <RecordedCrashError>[];

  @override
  void recordFlutterError(FlutterErrorDetails details) {
    flutterErrors.add(details);
  }

  @override
  void recordError(Object error, StackTrace? stack, {required bool fatal}) {
    errors.add(RecordedCrashError(error: error, stack: stack, fatal: fatal));
  }
}

final class RecordedCrashError {
  const RecordedCrashError({
    required this.error,
    required this.stack,
    required this.fatal,
  });

  final Object error;

  final StackTrace? stack;

  final bool fatal;
}
