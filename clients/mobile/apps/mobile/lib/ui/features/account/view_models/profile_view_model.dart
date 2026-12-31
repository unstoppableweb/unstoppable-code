import 'package:flutter/foundation.dart';
import 'package:mobile/data/protocol/generated/account.dart';
import 'package:mobile/data/repositories/profile_repository.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';

final class ProfileViewModel extends ChangeNotifier with DisposeSafeNotifier {
  ProfileViewModel({required this.repository});

  final ProfileRepository repository;

  bool _isSaving = false;
  Object? _error;

  bool get isSaving => _isSaving;

  Object? get error => _error;

  Future<UpdateProfileResponse?> updateName(String name) async {
    _isSaving = true;
    _error = null;
    notifyListenersSafe();
    try {
      return await repository.updateName(name);
    } catch (e) {
      _error = e;
      return null;
    } finally {
      _isSaving = false;
      notifyListenersSafe();
    }
  }
}
