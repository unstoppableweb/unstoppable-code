import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:mobile/services/analytics/product_analytics.dart';

abstract final class RelayConnectionEvents {
  static const String relayStart = 'computer_connect:relay_start';

  static const String relayEnd = 'computer_connect:relay_end';
}

abstract final class RelayConnectionProperties {
  static const String closeCause = 'close_cause';

  static const String connectionDurationMs = 'connection_duration_ms';

  static const String offlineDurationMs = 'offline_duration_ms';

  static const String previousCloseCause = 'previous_close_cause';

  static const String isForeground = 'is_foreground';
}

final class RelayConnectionReporter {
  RelayConnectionReporter({
    required this._analytics,
    required this._isForeground,
    DateTime Function()? now,
  }) : _now = now ?? DateTime.now;

  final ProductAnalytics _analytics;
  final bool Function() _isForeground;
  final DateTime Function() _now;
  DateTime? _openedAt;
  ({DateTime at, String cause})? _ended;

  StreamSubscription<CoreEvent> watch(Stream<CoreEvent> events) =>
      events.listen(_report);

  void _report(CoreEvent event) {
    switch (event.event) {
      case BridgeEvent_RelayOpened():
        final now = _now();
        final ended = _ended;
        _openedAt = now;
        _ended = null;
        _analytics.capture(RelayConnectionEvents.relayStart, {
          RelayConnectionProperties.isForeground: _isForeground(),
          if (ended != null) ...{
            RelayConnectionProperties.offlineDurationMs: now
                .difference(ended.at)
                .inMilliseconds,
            RelayConnectionProperties.previousCloseCause: ended.cause,
          },
        });
      case BridgeEvent_RelayClosed(:final cause):
        final now = _now();
        final openedAt = _openedAt;
        _openedAt = null;
        _ended = (at: now, cause: cause);
        _analytics.capture(RelayConnectionEvents.relayEnd, {
          RelayConnectionProperties.closeCause: cause,
          RelayConnectionProperties.isForeground: _isForeground(),
          if (openedAt != null)
            RelayConnectionProperties.connectionDurationMs: now
                .difference(openedAt)
                .inMilliseconds,
        });
      default:
    }
  }
}
