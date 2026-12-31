import 'package:flutter/foundation.dart';
import 'package:mobile/data/protocol/generated/organization.dart';
import 'package:mobile/data/repositories/org_settings_repository.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';

enum EnforcedSyncScope { transcripts, summaries, plans, metadata }

final class OrgSettingsViewModel extends ChangeNotifier
    with DisposeSafeNotifier {
  OrgSettingsViewModel({required this.repository});

  final OrgSettingsRepository repository;

  bool _isLoading = false;
  bool _isBusy = false;
  OrganizationDetail? _organization;
  Object? _error;
  Object? _actionError;

  bool get isLoading => _isLoading;

  bool get isBusy => _isBusy;

  OrganizationDetail? get organization => _organization;

  Object? get error => _error;

  String? get errorMessage => presentableErrorMessage(_error);

  Object? get actionError => _actionError;

  String? get actionErrorMessage => presentableErrorMessage(_actionError);

  EnforcedSyncScopes get enforcedSync =>
      _organization?.enforcedSync ?? const EnforcedSyncScopes();

  OrganizationGitHubConnectionDetail get githubConnection =>
      _organization?.githubConnection ??
      const OrganizationGitHubConnectionDetail(
        connected: false,
        accountLogin: null,
      );

  bool get canEditSettings {
    final role = _organization?.viewerRole;
    return role == OrganizationRole.admin || role == OrganizationRole.owner;
  }

  bool isScopeEnforced(EnforcedSyncScope scope) => switch (scope) {
    EnforcedSyncScope.transcripts => enforcedSync.transcripts == true,
    EnforcedSyncScope.summaries => enforcedSync.summaries == true,
    EnforcedSyncScope.plans => enforcedSync.plans == true,
    EnforcedSyncScope.metadata => enforcedSync.metadata == true,
  };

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

  Future<void> setScopeEnforced(EnforcedSyncScope scope, bool enforced) =>
      _runAction(() async {
        final next = _withScope(enforcedSync, scope, enforced);
        await repository.setEnforcedSync(next);
        _organization = await repository.fetchOrganization();
      });

  Future<void> disconnectGitHub() => _runAction(() async {
    await repository.disconnectGitHub();
    _organization = await repository.fetchOrganization();
  });

  static EnforcedSyncScopes _withScope(
    EnforcedSyncScopes scopes,
    EnforcedSyncScope scope,
    bool value,
  ) => EnforcedSyncScopes(
    transcripts: scope == EnforcedSyncScope.transcripts
        ? value
        : scopes.transcripts,
    summaries: scope == EnforcedSyncScope.summaries ? value : scopes.summaries,
    plans: scope == EnforcedSyncScope.plans ? value : scopes.plans,
    metadata: scope == EnforcedSyncScope.metadata ? value : scopes.metadata,
  );
}
