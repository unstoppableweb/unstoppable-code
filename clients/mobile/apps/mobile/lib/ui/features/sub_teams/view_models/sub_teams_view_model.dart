import 'package:flutter/foundation.dart';
import 'package:mobile/data/protocol/generated/organization.dart';
import 'package:mobile/data/repositories/sub_teams_repository.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';

final class SubTeamsViewModel extends ChangeNotifier with DisposeSafeNotifier {
  SubTeamsViewModel({required this.repository});

  final SubTeamsRepository repository;

  bool _isLoading = false;
  OrganizationDetail? _organization;
  Object? _error;
  bool _isBusy = false;
  Object? _actionError;

  bool get isLoading => _isLoading;

  OrganizationDetail? get organization => _organization;

  Object? get error => _error;

  String? get errorMessage => presentableErrorMessage(_error);

  bool get isBusy => _isBusy;

  Object? get actionError => _actionError;

  String? get actionErrorMessage => presentableErrorMessage(_actionError);

  List<OrganizationSubTeam> get subTeams => _organization?.subTeams ?? const [];

  List<OrganizationMember> get members => _organization?.members ?? const [];

  bool get canManageSubTeams {
    final role = _organization?.viewerRole;
    return role == OrganizationRole.admin || role == OrganizationRole.owner;
  }

  List<OrganizationMember> membersInTeam(String teamId) => members
      .where((m) => m.subTeamIds.contains(teamId))
      .toList(growable: false);

  Future<void> load() async {
    _isLoading = true;
    _error = null;
    notifyListenersSafe();
    try {
      _organization = await repository.fetchOrganization();
    } catch (e) {
      _error = e;
      _organization = null;
    } finally {
      _isLoading = false;
      notifyListenersSafe();
    }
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

  Future<void> createSubTeam(String name) => _runAction(() async {
    _organization = await repository.createSubTeam(name);
  });

  Future<void> renameSubTeam(String teamId, String name) =>
      _runAction(() async {
        _organization = await repository.renameSubTeam(
          teamId: teamId,
          name: name,
        );
      });

  Future<void> deleteSubTeam(String teamId) => _runAction(() async {
    _organization = await repository.deleteSubTeam(teamId);
  });

  Future<void> setMembership(String teamId, List<String> memberUserIds) =>
      _runAction(() async {
        _organization = await repository.setMembership(
          teamId: teamId,
          memberUserIds: memberUserIds,
        );
      });
}
