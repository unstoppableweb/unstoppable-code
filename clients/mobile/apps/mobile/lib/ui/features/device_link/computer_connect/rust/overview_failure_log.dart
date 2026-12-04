import 'package:computer_connect_core/computer_connect_core.dart';

/// The log lines for an overview's unreadable desktop replies, at most one
/// per episode. A failure logs once until a read succeeds, however many
/// refreshes clear and repeat it; skipped roster rows log their count when
/// it changes. Lines carry the core's fixed reply codes and channel names,
/// never project or worktree IDs.
final class OverviewFailureLog {
  String? _failure;
  var _skipped = 0;

  List<String> lines(OverviewView view) {
    final lines = <String>[];
    final code = view.errorCode;
    final channel = view.errorChannel;
    if (code != null && channel != null) {
      final failure = '$code ($channel)';
      if (failure != _failure) {
        _failure = failure;
        lines.add('Computer overview reply unreadable: $failure');
      }
    } else if (code == null && view.hasInventory && !view.loading) {
      _failure = null;
    }
    final skipped = view.skippedWorktrees.length;
    if (skipped != _skipped) {
      _skipped = skipped;
      if (skipped > 0) {
        lines.add(
          'Computer overview roster skipped $skipped unreadable '
          'projects:load worktree ${skipped == 1 ? 'row' : 'rows'}',
        );
      }
    }
    return lines;
  }
}
