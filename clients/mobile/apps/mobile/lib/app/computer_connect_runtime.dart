import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:mobile/services/analytics/product_analytics.dart';
import 'package:mobile/services/network_changes.dart';
import 'package:provider/provider.dart';

import 'computer_connect_transport.dart';
import 'rust_computer_connect.dart';

/// Holds the Computer Connect core for the app's lifetime.
class ComputerConnectRuntimeScope extends StatelessWidget {
  const ComputerConnectRuntimeScope({
    super.key,
    required this.analytics,
    required this.child,
  });

  final ProductAnalytics analytics;
  final Widget child;

  @override
  Widget build(BuildContext context) => Provider<ComputerConnectTransport>(
    create: (_) => RustComputerConnectTransport(
      analytics: analytics,
      // No lifecycle state yet means the app is still starting in front.
      isForeground: () => switch (WidgetsBinding.instance.lifecycleState) {
        null || AppLifecycleState.resumed => true,
        _ => false,
      },
      networkChanges: networkChanges(),
    ),
    dispose: (_, transport) => unawaited(transport.close()),
    child: child,
  );
}
