library;

import 'dart:ui';

import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/data/models/computer_activity/pr_check.dart';
import 'package:mobile/ui/core/status_colors.dart';

enum PrCheckDisplayState {
  queued('Queued'),
  running('Running'),
  succeeded('Succeeded'),
  failed('Failed'),
  canceled('Canceled'),
  timedOut('Timed out'),
  skipped('Skipped'),
  actionRequired('Action required'),
  neutral('Neutral'),

  pending('Pending');

  const PrCheckDisplayState(this.label);
  final String label;

  bool get isRunning => this == running;

  Color color(StatusColors colors) => switch (this) {
    running => colors.active,
    queued || skipped || pending => colors.quaternary,
    succeeded => colors.success,
    failed || timedOut => colors.failed,
    actionRequired => colors.warning,
    canceled || neutral => colors.neutral,
  };

  CanopyGlyph? get glyph => switch (this) {
    running => null,
    queued || pending => CanopyGlyph.clock,
    succeeded => CanopyGlyph.checkmark1,
    failed => CanopyGlyph.crossSmall,
    timedOut => CanopyGlyph.stopwatch,
    canceled => CanopyGlyph.stop,
    actionRequired => CanopyGlyph.warningSign,
    skipped || neutral => CanopyGlyph.minusSmall,
  };
}

PrCheckDisplayState prCheckDisplayState(RemotePrCheck check) =>
    switch (check.executionState) {
      'queued' => PrCheckDisplayState.queued,
      'running' => PrCheckDisplayState.running,
      'success' => PrCheckDisplayState.succeeded,
      'failure' => PrCheckDisplayState.failed,
      'cancelled' => PrCheckDisplayState.canceled,
      'timed_out' => PrCheckDisplayState.timedOut,
      'skipped' => PrCheckDisplayState.skipped,
      'action_required' => PrCheckDisplayState.actionRequired,
      'neutral' => PrCheckDisplayState.neutral,
      null => switch (check.status) {
        'success' => PrCheckDisplayState.succeeded,
        'failure' => PrCheckDisplayState.failed,
        'pending' => PrCheckDisplayState.pending,
        _ => PrCheckDisplayState.neutral,
      },
      _ => PrCheckDisplayState.neutral,
    };

String prChecksHeaderLabel(List<RemotePrCheck> checks) {
  final passed = checks
      .where(
        (check) => prCheckDisplayState(check) == PrCheckDisplayState.succeeded,
      )
      .length;
  return 'Checks ($passed/${checks.length} passed)';
}

bool prChecksExpandedByDefault(String? checkStatus) =>
    checkStatus == 'failing' || checkStatus == 'pending';

String prCheckSemanticsLabel(RemotePrCheck check) {
  final label = '${check.name}, ${prCheckDisplayState(check).label}';
  return check.detailsUri == null ? label : '$label, opens in browser';
}
