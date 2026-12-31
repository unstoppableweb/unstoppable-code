import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:mobile/services/analytics/product_analytics.dart';
import 'package:mobile/services/network_changes.dart';
import 'package:provider/provider.dart';

import 'package:mobile/ui/core/proxied_page/proxied_page_storage.dart';
import 'package:mobile/ui/core/web_page_routes.dart';

import 'computer_connect_transport.dart';
import 'proxied_page_web_data.dart';
import 'rust_computer_connect.dart';

class ComputerConnectRuntimeScope extends StatelessWidget {
  const ComputerConnectRuntimeScope({
    super.key,
    required this.analytics,
    required this.child,
  });

  final ProductAnalytics analytics;
  final Widget child;

  @override
  Widget build(BuildContext context) => MultiProvider(
    providers: [
      Provider(create: (_) => WebPageRoutes(applyWebPageRoute)),
      Provider<ComputerConnectTransport>(
        create: (context) => RustComputerConnectTransport(
          analytics: analytics,
          isForeground: () => switch (WidgetsBinding.instance.lifecycleState) {
            null || AppLifecycleState.resumed => true,
            _ => false,
          },
          networkChanges: networkChanges(),
          pages: SharedProxiedPageStorage(
            PlatformProxiedPageWebData(context.read<WebPageRoutes>()),
            const SharedPrefsProxiedPageRouteMarker(),
          ),
        ),
        dispose: (_, transport) => unawaited(transport.close()),
      ),
    ],
    child: child,
  );
}
