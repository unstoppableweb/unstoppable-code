import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/ui/core/widgets/state_message_view.dart';

import 'decisions_inbox.dart';

typedef DecisionsClosedOff = ({
  CanopyGlyph glyph,
  String title,
  String? message,
});

DecisionsClosedOff? decisionsClosedOff(DecisionsInbox inbox) =>
    switch (inbox.status) {
      DecisionsStatus.off => (
        glyph: CanopyGlyph.squareChecklist,
        title: "Decisions aren't available on ${inbox.computerName}",
        message: null,
      ),
      DecisionsStatus.outdated => (
        glyph: CanopyGlyph.monitorDown,
        title: 'Update the desktop app',
        message:
            '${inbox.computerName} needs a newer version of the desktop app '
            'to show its decisions here.',
      ),
      _ => null,
    };

class DecisionsStatusView extends StatelessWidget {
  const DecisionsStatusView({
    super.key,
    required this.inbox,
    required this.ready,
    this.loading = const SizedBox.shrink(),
    this.scrollable = true,
  });

  final DecisionsInbox inbox;
  final Widget ready;
  final Widget loading;
  final bool scrollable;

  @override
  Widget build(BuildContext context) {
    if (decisionsClosedOff(inbox) case final closedOff?) {
      return StateMessageView(
        glyph: closedOff.glyph,
        title: closedOff.title,
        message: closedOff.message,
        scrollable: scrollable,
      );
    }
    return switch (inbox.status) {
      DecisionsStatus.ready => ready,
      DecisionsStatus.loading ||
      DecisionsStatus.off ||
      DecisionsStatus.outdated => loading,
      DecisionsStatus.failed => StateMessageView(
        glyph: CanopyGlyph.warningSign,
        title: "Couldn't load decisions.",
        onRetry: inbox.refresh,
        retryLabel: 'Try again',
        scrollable: scrollable,
      ),
      DecisionsStatus.offline => DecisionsOfflineView(
        inbox: inbox,
        scrollable: scrollable,
      ),
    };
  }
}

class DecisionsOfflineView extends StatelessWidget {
  const DecisionsOfflineView({
    super.key,
    required this.inbox,
    this.scrollable = true,
  });

  final DecisionsInbox inbox;
  final bool scrollable;

  @override
  Widget build(BuildContext context) => StateMessageView(
    glyph: CanopyGlyph.monitor,
    title: '${inbox.computerName} is offline',
    message: 'Its decisions show here when it reconnects.',
    onRetry: inbox.source.reconnect,
    retryLabel: 'Try again',
    scrollable: scrollable,
  );
}
