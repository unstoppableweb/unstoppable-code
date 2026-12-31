import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/auth_source.dart';
import 'package:mobile/data/repositories/auth_sources_repository.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';

final class AuthSourcesViewModel extends ChangeNotifier
    with DisposeSafeNotifier {
  AuthSourcesViewModel({required this.repository});

  final AuthSourcesRepository repository;

  bool _isLoading = false;
  bool _isMutating = false;
  List<AuthSource> _sources = const [];
  Object? _error;

  bool get isLoading => _isLoading;

  bool get isMutating => _isMutating;

  List<AuthSource> get sources => List.unmodifiable(_sources);

  Object? get error => _error;

  Future<void> load() async {
    _isLoading = true;
    _error = null;
    notifyListenersSafe();
    try {
      final response = await repository.list();
      _sources = response.sources;
    } catch (e) {
      _error = e;
      _sources = const [];
    } finally {
      _isLoading = false;
      notifyListenersSafe();
    }
  }

  Future<bool> unlink(AuthSource source) async {
    _isMutating = true;
    _error = null;
    notifyListenersSafe();
    try {
      await repository.unlink(
        providerId: source.providerId,
        accountId: source.accountId,
      );
      _sources = _sources
          .where((s) => s.accountId != source.accountId)
          .toList(growable: false);
      try {
        final response = await repository.list();
        _sources = response.sources;
      } catch (_) {
        _sources = _withRecomputedCanUnlink(_sources);
      }
      return true;
    } catch (e) {
      _error = e;
      return false;
    } finally {
      _isMutating = false;
      notifyListenersSafe();
    }
  }

  static List<AuthSource> _withRecomputedCanUnlink(List<AuthSource> sources) {
    final canUnlink = sources.length > 1;
    return sources
        .map((s) => s.copyWith(canUnlink: canUnlink))
        .toList(growable: false);
  }
}
