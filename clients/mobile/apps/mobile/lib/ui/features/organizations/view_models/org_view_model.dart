import 'package:flutter/foundation.dart';
import 'package:mobile/data/repositories/org_repository.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';

final class OrgViewModel extends ChangeNotifier with DisposeSafeNotifier {
  OrgViewModel({required this.repository});

  final OrgRepository repository;

  bool _isMutating = false;
  Object? _error;

  bool get isMutating => _isMutating;

  Object? get error => _error;

  String? get errorMessage {
    final failure = _error;
    return failure is ApiException ? apiErrorMessage(failure) : null;
  }

  Future<String?> create(String name) async {
    _isMutating = true;
    _error = null;
    notifyListenersSafe();
    String? newOrgId;
    try {
      final detail = await repository.create(name);
      newOrgId = detail.id;
    } catch (e) {
      _error = e;
    } finally {
      _isMutating = false;
      notifyListenersSafe();
    }
    return newOrgId;
  }

  Future<bool> rename({required String orgId, required String name}) async {
    _isMutating = true;
    _error = null;
    notifyListenersSafe();
    var ok = false;
    try {
      await repository.rename(orgId: orgId, name: name);
      ok = true;
    } catch (e) {
      _error = e;
    } finally {
      _isMutating = false;
      notifyListenersSafe();
    }
    return ok;
  }

  Future<bool> leave(String orgId) async {
    _isMutating = true;
    _error = null;
    notifyListenersSafe();
    var ok = false;
    try {
      await repository.leave(orgId);
      ok = true;
    } catch (e) {
      _error = e;
    } finally {
      _isMutating = false;
      notifyListenersSafe();
    }
    return ok;
  }

  Future<bool> delete(String orgId) async {
    _isMutating = true;
    _error = null;
    notifyListenersSafe();
    var ok = false;
    try {
      await repository.delete(orgId);
      ok = true;
    } catch (e) {
      _error = e;
    } finally {
      _isMutating = false;
      notifyListenersSafe();
    }
    return ok;
  }
}
