import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:mobile/services/analytics/product_analytics.dart';

/// PostHog events for the Computer Connect relay socket. Fixed constants:
/// renaming one splits historical analytics (see the `posthog-event-naming`
/// skill).
abstract final class RelayConnectionEvents {
  /// The account's relay socket opened.
  static const String relayStart = 'computer_connect:relay_start';

  /// The account's relay socket ended, for any reason.
  static const String relayEnd = 'computer_connect:relay_end';
}

/// Fixed property keys for [RelayConnectionEvents].
abstract final class RelayConnectionProperties {
  /// Why the socket ended: the core's payload-free cause code, such as
  /// `read_failed_io_connection_reset`, `relay_close_1001` or
  /// `closed_by_device`.
  static const String closeCause = 'close_cause';

  /// How long the socket that ended had been open.
  static const String connectionDurationMs = 'connection_duration_ms';

  /// How long the relay was closed before this socket opened. Omitted for
  /// the first socket this core opened.
  static const String offlineDurationMs = 'offline_duration_ms';

  /// The [closeCause] of the socket before this one, so reconnects after a
  /// drop can be told apart from returns after the app closed it on purpose
  /// (`closed_by_device`, as when it stays in the background). Omitted
  /// with [offlineDurationMs].
  static const String previousCloseCause = 'previous_close_cause';

  /// Whether the app was in the foreground when the event happened.
  static const String isForeground = 'is_foreground';
}

/// Reports the relay socket opening and ending, so drops and reconnect
/// times can be measured by cause. The events carry no content and no
/// identifier.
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

  /// Reports [events] until the returned subscription is cancelled.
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
