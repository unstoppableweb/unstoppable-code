import 'package:flutter/foundation.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';

abstract base class AccountToggleViewModel extends ChangeNotifier
    with DisposeSafeNotifier {
  AccountToggleViewModel({required this.isConfigured});

  final bool Function() isConfigured;

  bool _enabled = true;
  bool _isLoading = false;
  bool _isMutating = false;
  Object? _error;

  bool get enabled => _enabled;
  bool get isLoading => _isLoading;
  bool get isMutating => _isMutating;
  Object? get error => _error;

  @protected
  Future<bool> read();

  @protected
  Future<void> write(bool value);

  Future<void> load() async {
    if (!isConfigured()) return;
    _isLoading = true;
    _error = null;
    notifyListenersSafe();
    try {
      _enabled = await read();
    } catch (e) {
      _error = e;
    } finally {
      _isLoading = false;
      notifyListenersSafe();
    }
  }

  Future<void> setEnabled(bool value) async {
    if (_enabled == value) return;

    if (!isConfigured()) {
      _enabled = value;
      notifyListenersSafe();
      return;
    }

    final previous = _enabled;
    _enabled = value;
    _isMutating = true;
    _error = null;
    notifyListenersSafe();
    try {
      await write(value);
    } catch (e) {
      _enabled = previous;
      _error = e;
    } finally {
      _isMutating = false;
      notifyListenersSafe();
    }
  }
}
