import 'package:flutter/foundation.dart';
import 'package:mobile/data/protocol/generated/api_keys.dart';
import 'package:mobile/data/repositories/api_keys_repository.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';

final class ApiKeysViewModel extends ChangeNotifier with DisposeSafeNotifier {
  ApiKeysViewModel({required this.repository});

  final ApiKeysRepository repository;

  bool _isLoading = false;
  bool _isMutating = false;
  List<UserApiKeyListItem> _keys = const [];
  Object? _error;

  bool get isLoading => _isLoading;

  bool get isMutating => _isMutating;

  List<UserApiKeyListItem> get keys => List.unmodifiable(_keys);

  Object? get error => _error;

  Future<void> load() async {
    _isLoading = true;
    _error = null;
    notifyListenersSafe();
    try {
      _keys = await repository.list();
    } catch (e) {
      _error = e;
      _keys = const [];
    } finally {
      _isLoading = false;
      notifyListenersSafe();
    }
  }

  Future<String?> create(String name) async {
    _isMutating = true;
    _error = null;
    notifyListenersSafe();
    try {
      final response = await repository.create(name);
      _keys = [response.userApiKey, ..._keys];
      try {
        _keys = await repository.list();
      } catch (_) {}
      return response.token;
    } catch (e) {
      _error = e;
      return null;
    } finally {
      _isMutating = false;
      notifyListenersSafe();
    }
  }

  Future<bool> revoke(String id) async {
    _isMutating = true;
    _error = null;
    notifyListenersSafe();
    try {
      await repository.revoke(id);
      _keys = _keys.where((key) => key.id != id).toList(growable: false);
      try {
        _keys = await repository.list();
      } catch (_) {}
      return true;
    } catch (e) {
      _error = e;
      return false;
    } finally {
      _isMutating = false;
      notifyListenersSafe();
    }
  }
}
