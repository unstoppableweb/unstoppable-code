import 'package:flutter/widgets.dart';
import 'package:mobile/config/app_config.dart';
import 'package:mobile/services/analytics/hosted_analytics.dart';
import 'package:mobile/ui/core/usage_data_controller.dart';
import 'package:mobile/ui/features/auth/view_models/auth_view_model.dart';
import 'package:provider/provider.dart';
import 'package:provider/single_child_widget.dart';

HostedAnalyticsState hostedAnalyticsState({
  required bool hasAuthApiConfig,
  required bool analyticsEnabled,
  required bool hasAccount,
  required String? selectedOrganizationId,
  required String? personalOrganizationId,
}) => HostedAnalyticsState(
  allowed: hasAuthApiConfig && analyticsEnabled,
  organizationId: hasAccount
      ? selectedOrganizationId ?? personalOrganizationId
      : null,
);

class HostedAnalyticsBinding extends SingleChildStatefulWidget {
  const HostedAnalyticsBinding({
    super.key,
    required this.analytics,
    super.child,
  });

  final HostedAnalytics analytics;

  @override
  State<HostedAnalyticsBinding> createState() => _HostedAnalyticsBindingState();
}

class _HostedAnalyticsBindingState
    extends SingleChildState<HostedAnalyticsBinding> {
  late final UsageDataController _usageData;
  late final AuthViewModel _auth;
  HostedAnalyticsState? _sent;

  @override
  void initState() {
    super.initState();
    _usageData = context.read<UsageDataController>()..addListener(_apply);
    _auth = context.read<AuthViewModel>()..addListener(_apply);
    _apply();
  }

  void _apply() {
    final next = hostedAnalyticsState(
      hasAuthApiConfig: AppConfig.hasAuthApiConfig,
      analyticsEnabled: _usageData.analyticsEnabled,
      hasAccount: _auth.hasAccount,
      selectedOrganizationId: _auth.workspaceContext.organizationId,
      personalOrganizationId: _auth.personalOrganizationId,
    );
    if (next == _sent) return;
    _sent = next;
    widget.analytics.update(next);
  }

  @override
  void dispose() {
    _usageData.removeListener(_apply);
    _auth.removeListener(_apply);
    super.dispose();
  }

  @override
  Widget buildWithChild(BuildContext context, Widget? child) => child!;
}
