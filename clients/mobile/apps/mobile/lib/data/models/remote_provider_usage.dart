library;

import 'package:mobile/data/protocol/generated/provider_usage.dart';

const String kProviderUsageEntityType = 'provider_usage';

final class RemoteProviderUsageUpdate {
  const RemoteProviderUsageUpdate(this.projection);

  final RemoteControlProviderUsageProjection? projection;
}

RemoteProviderUsageUpdate? parseProviderUsageEntities(
  Object? entities, {
  bool authoritative = false,
}) {
  if (entities is! List) return null;
  for (final row in entities.whereType<Map<String, dynamic>>()) {
    if (row['entityType'] != kProviderUsageEntityType) continue;
    final payload = row['payload'];
    if (payload is! Map<String, dynamic>) return null;
    try {
      return RemoteProviderUsageUpdate(
        RemoteControlProviderUsageProjection.fromJson(payload),
      );
    } catch (_) {
      return null;
    }
  }
  return authoritative ? const RemoteProviderUsageUpdate(null) : null;
}

bool removesProviderUsage(Object? removed) =>
    removed is List &&
    removed.whereType<Map<String, dynamic>>().any(
      (row) => row['entityType'] == kProviderUsageEntityType,
    );
