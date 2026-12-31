enum SessionFailureStage {
  storageRead('STORAGE_READ'),
  storageWrite('STORAGE_WRITE'),
  storageClear('STORAGE_CLEAR'),
  storageReset('STORAGE_RESET'),
  signOutCleanup('SIGN_OUT_CLEANUP'),
  serverSignOut('SERVER_SIGN_OUT'),
  transportSetup('AUTH_SETUP'),
  network('NETWORK'),
  timeout('TIMEOUT'),
  httpStatus('HTTP'),
  malformedResponse('BAD_RESPONSE'),
  interrupted('INTERRUPTED'),
  unknown('UNKNOWN');

  const SessionFailureStage(this.code);

  final String code;
}

final class SessionFailure implements Exception {
  const SessionFailure(
    this.stage, {
    this.errorType,
    this.causes = const [],
    this.detail,
    this.statusCode,
    this.timedOut = false,
  });

  final SessionFailureStage stage;
  final String? errorType;
  final List<String> causes;
  final String? detail;
  final int? statusCode;
  final bool timedOut;

  String get code =>
      statusCode == null ? stage.code : '${stage.code}_$statusCode';

  String get displayCode => [
    code,
    ?switch (stage) {
      SessionFailureStage.timeout || SessionFailureStage.httpStatus => null,
      SessionFailureStage.network => detail,
      _ => causes.lastOrNull ?? detail ?? errorType,
    },
  ].join(' / ');

  @override
  String toString() => [
    'SessionFailure $code',
    if (errorType != null) 'type=$errorType',
    if (causes.isNotEmpty) 'causes=${causes.join('>')}',
    if (detail != null) 'detail=$detail',
  ].join(' ');
}
