import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/incoming_invitation.dart';
import 'package:mobile/data/repositories/incoming_invitations_repository.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';

final class IncomingInvitationsViewModel extends ChangeNotifier
    with DisposeSafeNotifier {
  IncomingInvitationsViewModel({
    required this.repository,
    this.loadTimeout = const Duration(seconds: 30),
  });

  final IncomingInvitationsRepository repository;

  final Duration loadTimeout;

  int _loadGeneration = 0;
  bool _hasLoaded = false;
  bool _isLoading = false;
  List<IncomingInvitation> _invitations = const [];
  Object? _error;
  bool _isBusy = false;
  Object? _actionError;

  bool get isLoading => _isLoading;
  List<IncomingInvitation> get invitations => List.unmodifiable(_invitations);
  Object? get error => _error;

  String? get errorMessage => presentableErrorMessage(_error);

  bool get isBusy => _isBusy;
  Object? get actionError => _actionError;

  String? get actionErrorMessage => presentableErrorMessage(_actionError);

  bool get hasInvitations => _invitations.isNotEmpty;

  bool get hasLoaded => _hasLoaded;

  Future<void> load() async {
    final generation = ++_loadGeneration;
    _isLoading = true;
    _error = null;
    _actionError = null;
    notifyListenersSafe();
    try {
      final invitations = await repository.fetchIncomingInvitations().timeout(
        loadTimeout,
      );
      if (generation != _loadGeneration) return;
      _invitations = invitations;
    } catch (e) {
      if (generation != _loadGeneration) return;
      _error = e;
      _invitations = const [];
    } finally {
      if (generation == _loadGeneration) {
        _isLoading = false;
        _hasLoaded = true;
        notifyListenersSafe();
      }
    }
  }

  Future<void> accept(String inviteId) =>
      _respond(inviteId: inviteId, accept: true);

  Future<void> decline(String inviteId) =>
      _respond(inviteId: inviteId, accept: false);

  Future<void> _respond({
    required String inviteId,
    required bool accept,
  }) async {
    _isBusy = true;
    _actionError = null;
    notifyListenersSafe();
    try {
      await repository.respondToInvitation(inviteId: inviteId, accept: accept);
      _invitations = _invitations
          .where((i) => i.id != inviteId)
          .toList(growable: false);
    } catch (e) {
      _actionError = e;
      rethrow;
    } finally {
      _isBusy = false;
      notifyListenersSafe();
    }
  }
}
