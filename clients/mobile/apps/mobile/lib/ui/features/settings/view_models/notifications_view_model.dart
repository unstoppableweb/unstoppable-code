import 'package:mobile/data/repositories/notification_preferences_repository.dart';
import 'package:mobile/ui/features/settings/view_models/account_toggle_view_model.dart';

final class NotificationsViewModel extends AccountToggleViewModel {
  NotificationsViewModel({
    required this.repository,
    required super.isConfigured,
  });

  final NotificationPreferencesRepository repository;

  @override
  Future<bool> read() async => (await repository.load()).pushEnabled;

  @override
  Future<void> write(bool value) => repository.update(pushEnabled: value);
}

final class DecisionAlertsViewModel extends AccountToggleViewModel {
  DecisionAlertsViewModel({
    required this.repository,
    required super.isConfigured,
  });

  final NotificationPreferencesRepository repository;

  @override
  Future<bool> read() => repository.loadDecisionAlerts();

  @override
  Future<void> write(bool value) =>
      repository.updateDecisionAlerts(enabled: value);
}
