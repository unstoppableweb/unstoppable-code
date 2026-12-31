final class HostedAnalyticsState {
  const HostedAnalyticsState({required this.allowed, this.organizationId});

  final bool allowed;

  final String? organizationId;

  @override
  bool operator ==(Object other) =>
      other is HostedAnalyticsState &&
      other.allowed == allowed &&
      other.organizationId == organizationId;

  @override
  int get hashCode => Object.hash(allowed, organizationId);
}

abstract interface class HostedAnalytics {
  void update(HostedAnalyticsState state);
}

final class NoopHostedAnalytics implements HostedAnalytics {
  const NoopHostedAnalytics();

  @override
  void update(HostedAnalyticsState state) {}
}
