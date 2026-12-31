import 'package:flutter/foundation.dart';
import 'package:mobile/data/models/incoming_invitation.dart';
import 'package:mobile/data/models/org_invite.dart';
import 'package:mobile/data/protocol/generated/organization.dart';
import 'package:mobile/data/repositories/members_repository.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';

final class MembersViewModel extends ChangeNotifier with DisposeSafeNotifier {
  MembersViewModel({required this.repository});

  final MembersRepository repository;

  bool _isLoading = false;
  OrganizationDetail? _organization;
  List<OutgoingInvite> _pendingInvites = const [];
  List<IncomingInvitation> _incomingInvitations = const [];
  Object? _error;
  bool _isBusy = false;
  Object? _actionError;

  bool get isLoading => _isLoading;
  OrganizationDetail? get organization => _organization;
  List<OutgoingInvite> get pendingInvites => List.unmodifiable(_pendingInvites);
  List<IncomingInvitation> get incomingInvitations =>
      List.unmodifiable(_incomingInvitations);
  Object? get error => _error;

  String? get errorMessage => presentableErrorMessage(_error);

  bool get isBusy => _isBusy;
  Object? get actionError => _actionError;

  String? get actionErrorMessage => presentableErrorMessage(_actionError);

  bool get canManageMembers {
    final role = _organization?.viewerRole;
    return role == OrganizationRole.admin || role == OrganizationRole.owner;
  }

  bool get canGrantAdmin => _organization?.viewerRole == OrganizationRole.owner;

  bool get canChangeRoles =>
      _organization?.viewerRole == OrganizationRole.owner;

  bool get canEditUsageStatsConfig => canManageMembers;

  bool canRemove(OrganizationMember member) {
    final viewerRole = _organization?.viewerRole;
    if (viewerRole == null || !canManageMembers) return false;
    return _rank(viewerRole) > _rank(member.role);
  }

  int _rank(OrganizationRole role) => switch (role) {
    OrganizationRole.owner => 3,
    OrganizationRole.admin => 2,
    OrganizationRole.member => 1,
  };

  Future<void> load() async {
    _isLoading = true;
    _error = null;
    notifyListenersSafe();
    try {
      final (organization, invites, incoming) = await (
        repository.fetchOrganization(),
        repository.fetchPendingInvites(),
        repository.fetchIncomingInvitations(),
      ).wait;
      _organization = organization;
      _pendingInvites = invites;
      _incomingInvitations = incoming;
    } catch (e) {
      _error = e;
      _organization = null;
      _pendingInvites = const [];
      _incomingInvitations = const [];
    } finally {
      _isLoading = false;
      notifyListenersSafe();
    }
  }

  Future<OutgoingInvite> submitInvite({
    required String email,
    required OrganizationRole role,
  }) async {
    final invite = await repository.inviteMember(email: email, role: role);
    _pendingInvites = [invite, ..._pendingInvites];
    notifyListenersSafe();
    return invite;
  }

  Future<void> _runAction(Future<void> Function() action) async {
    _isBusy = true;
    _actionError = null;
    notifyListenersSafe();
    try {
      await action();
    } catch (e) {
      _actionError = e;
      rethrow;
    } finally {
      _isBusy = false;
      notifyListenersSafe();
    }
  }

  Future<void> changeMemberRole(String memberId, OrganizationRole role) =>
      _runAction(() async {
        _organization = await repository.changeMemberRole(
          memberId: memberId,
          role: role,
        );
      });

  Future<void> removeMember(String memberId) => _runAction(() async {
    _organization = await repository.removeMember(memberId);
  });

  Future<void> revokeInvite(String inviteId) => _runAction(() async {
    await repository.revokeInvite(inviteId);
    _pendingInvites = _pendingInvites
        .where((i) => i.id != inviteId)
        .toList(growable: false);
  });

  Future<void> acceptInvitation(String inviteId) => _runAction(() async {
    await repository.respondToInvitation(inviteId: inviteId, accept: true);
    _incomingInvitations = _incomingInvitations
        .where((i) => i.id != inviteId)
        .toList(growable: false);
  });

  Future<void> declineInvitation(String inviteId) => _runAction(() async {
    await repository.respondToInvitation(inviteId: inviteId, accept: false);
    _incomingInvitations = _incomingInvitations
        .where((i) => i.id != inviteId)
        .toList(growable: false);
  });

  Future<void> setUsageStatsMinRole(OrganizationRole role) =>
      _runAction(() async {
        await repository.setUsageStatsMinRole(role);
        _organization = await repository.fetchOrganization();
      });
}
