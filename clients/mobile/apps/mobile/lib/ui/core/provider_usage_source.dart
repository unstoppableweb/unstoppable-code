import 'package:flutter/foundation.dart';
import 'package:mobile/data/protocol/generated/provider_usage.dart';

abstract interface class ProviderUsageSource implements Listenable {
  Object? get scopeKey;

  bool get isAvailable;

  ProviderUsageDelivery get delivery;

  RemoteControlProviderUsageProjection? get projection;

  bool isRefreshing(RemoteControlProviderUsageProvider provider);

  String? refreshFailure(RemoteControlProviderUsageProvider provider);

  Future<void> refresh(RemoteControlProviderUsageProvider provider);
}

enum ProviderUsageDelivery { live, reconnecting, unreachable }
