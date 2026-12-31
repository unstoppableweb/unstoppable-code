import 'package:mobile/data/models/session_failure.dart';
import 'package:mobile/services/crash_reporting.dart';

final class SessionFailureReports {
  SessionFailureReports(this._crashReporter, {required this._isEnabled});

  final CrashReporter? _crashReporter;
  final bool Function() _isEnabled;
  final Set<String> _recorded = {};

  void record(SessionFailure failure, StackTrace stack) {
    if (!_isEnabled() || !_recorded.add('$failure')) return;
    _crashReporter?.recordError(failure, stack, fatal: false);
  }
}
