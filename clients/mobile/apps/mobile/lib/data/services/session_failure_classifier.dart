import 'dart:async';

import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:mobile/data/models/session_failure.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/data/services/auth_transport_exception.dart';

typedef SessionFailureReporter =
    void Function(SessionFailure failure, StackTrace stack);

SessionFailure classifySessionFailure(
  Object error, {
  SessionFailureStage? stage,
}) {
  if (error is SessionFailure) return error;
  return SessionFailure(
    stage ?? _stageOf(error),
    errorType: error is AuthTransportException
        ? error.errorType
        : '${error.runtimeType}',
    causes: error is PlatformException ? _nativeCauses(error) : const [],
    detail: switch (error) {
      PlatformException() => _nativeStatus(error),
      AuthTransportException(:final code?) when _safeCode.hasMatch(code) =>
        code,
      _ => null,
    },
    statusCode: error is ApiException ? error.statusCode : null,
    timedOut: error is TimeoutException,
  );
}

SessionFailureStage _stageOf(Object error) => switch (error) {
  ApiException() => SessionFailureStage.httpStatus,
  AuthTransportException(reachedNetwork: false) =>
    SessionFailureStage.transportSetup,
  http.ClientException() => SessionFailureStage.network,
  TimeoutException() => SessionFailureStage.timeout,
  FormatException() || TypeError() => SessionFailureStage.malformedResponse,
  _ => SessionFailureStage.unknown,
};

final RegExp _safeCode = RegExp(r'^[A-Za-z0-9_]{1,64}$');

final RegExp _nativeThrowable = RegExp(
  r'^(?:Caused by: )?(?:[A-Za-z_][\w$]*\.)+([A-Z][\w$]*(?:Exception|Error))(?=:|\s*$)',
  multiLine: true,
);

final RegExp _keystoreCode = RegExp(r'internal Keystore code: (-?\d{1,9})');

const int _maxNativeCauses = 6;

List<String> _nativeCauses(PlatformException error) {
  final details = error.details;
  if (details is! String) return const [];
  return [
    for (final match
        in _nativeThrowable.allMatches(details).take(_maxNativeCauses))
      match.group(1)!,
  ];
}

String? _nativeStatus(PlatformException error) {
  final details = error.details;
  if (details is int) return 'OSStatus_$details';
  if (details is! String) return null;
  final code = _keystoreCode.firstMatch(details)?.group(1);
  return code == null ? null : 'Keystore_$code';
}
