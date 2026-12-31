import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/two_factor.dart';
import 'package:mobile/data/repositories/two_factor_repository.dart';
import 'package:mobile/data/services/two_factor_api_service.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';

final class TwoFactorViewModel extends ChangeNotifier with DisposeSafeNotifier {
  TwoFactorViewModel({required this.repository, required this.issuer});

  final TwoFactorRepository repository;

  final String issuer;

  bool _isLoading = false;
  bool _isMutating = false;
  bool _enabled = false;
  bool _hasCredentialAuthSource = false;
  bool _loadFailed = false;
  TwoFactorStep _step = TwoFactorStep.idle;
  TwoFactorEnrollment? _enrollment;
  List<String>? _lastBackupCodes;
  TwoFactorFailure? _failure;

  bool get isLoading => _isLoading;

  bool get isMutating => _isMutating;

  bool get enabled => _enabled;

  bool get hasCredentialAuthSource => _hasCredentialAuthSource;

  bool get loadFailed => _loadFailed;

  TwoFactorStep get step => _step;

  TwoFactorEnrollment? get enrollment => _enrollment;

  List<String>? get lastBackupCodes => _lastBackupCodes;

  TwoFactorFailure? get failure => _failure;

  Future<void> load() async {
    _isLoading = true;
    _failure = null;
    notifyListenersSafe();
    try {
      final status = await repository.fetchStatus();
      _enabled = status.enabled;
      _hasCredentialAuthSource = status.hasCredentialAuthSource;
      _loadFailed = false;
    } catch (_) {
      _loadFailed = true;
    } finally {
      _isLoading = false;
      notifyListenersSafe();
    }
  }

  Future<bool> beginEnrollment({String? password}) async {
    _isMutating = true;
    _failure = null;
    notifyListenersSafe();
    try {
      final enrollment = await repository.beginEnrollment(
        issuer: issuer,
        password: password,
      );
      _enrollment = enrollment;
      _step = TwoFactorStep.awaitingCode;
      return true;
    } on TwoFactorException catch (e) {
      _failure = e.failure;
      return false;
    } catch (_) {
      _failure = TwoFactorFailure.unknown;
      return false;
    } finally {
      _isMutating = false;
      notifyListenersSafe();
    }
  }

  Future<bool> verifyEnrollment(String code) async {
    final enrollment = _enrollment;
    if (enrollment == null) return false;
    _isMutating = true;
    _failure = null;
    notifyListenersSafe();
    try {
      await repository.verifyEnrollment(code: code);
      _enabled = true;
      _lastBackupCodes = enrollment.backupCodes;
      _enrollment = null;
      _step = TwoFactorStep.idle;
      return true;
    } on TwoFactorException catch (e) {
      _failure = e.failure;
      return false;
    } catch (_) {
      _failure = TwoFactorFailure.unknown;
      return false;
    } finally {
      _isMutating = false;
      notifyListenersSafe();
    }
  }

  void cancelEnrollment() {
    _enrollment = null;
    _step = TwoFactorStep.idle;
    _failure = null;
    notifyListenersSafe();
  }

  void acknowledgeBackupCodes() {
    _lastBackupCodes = null;
    notifyListenersSafe();
  }

  Future<bool> disable({String? password}) async {
    _isMutating = true;
    _failure = null;
    notifyListenersSafe();
    try {
      await repository.disable(password: password);
      _enabled = false;
      return true;
    } on TwoFactorException catch (e) {
      _failure = e.failure;
      return false;
    } catch (_) {
      _failure = TwoFactorFailure.unknown;
      return false;
    } finally {
      _isMutating = false;
      notifyListenersSafe();
    }
  }
}

enum TwoFactorStep { idle, awaitingCode }
