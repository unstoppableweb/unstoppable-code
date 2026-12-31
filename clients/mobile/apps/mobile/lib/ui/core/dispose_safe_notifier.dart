import 'package:flutter/foundation.dart';

mixin DisposeSafeNotifier on ChangeNotifier {
  bool _disposed = false;

  bool get isDisposed => _disposed;

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }

  void notifyListenersSafe() {
    if (!_disposed) notifyListeners();
  }
}
