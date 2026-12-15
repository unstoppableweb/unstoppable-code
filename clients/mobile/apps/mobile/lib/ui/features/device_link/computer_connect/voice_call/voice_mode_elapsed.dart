import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

/// A call's length as `m:ss`, then `h:mm:ss` past an hour, as the shared
/// `useElapsed` formats it on desktop and web.
String formatVoiceElapsed(Duration elapsed) {
  final seconds = elapsed.inSeconds < 0 ? 0 : elapsed.inSeconds;
  final h = seconds ~/ 3600;
  final m = seconds ~/ 60 % 60;
  final s = (seconds % 60).toString().padLeft(2, '0');
  return h > 0 ? '$h:${m.toString().padLeft(2, '0')}:$s' : '$m:$s';
}

/// How long the call has run since [startedAt] (epoch milliseconds), redrawn
/// every second from the clock so it never drifts. Nothing until the call
/// first connects. Not a live region: a screen reader isn't told each tick.
class VoiceModeElapsed extends StatefulWidget {
  const VoiceModeElapsed({super.key, required this.startedAt});

  final int? startedAt;

  @override
  State<VoiceModeElapsed> createState() => _VoiceModeElapsedState();
}

class _VoiceModeElapsedState extends State<VoiceModeElapsed> {
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _sync();
  }

  @override
  void didUpdateWidget(VoiceModeElapsed old) {
    super.didUpdateWidget(old);
    if (old.startedAt != widget.startedAt) _sync();
  }

  void _sync() {
    _timer?.cancel();
    _timer = widget.startedAt == null
        ? null
        : Timer.periodic(const Duration(seconds: 1), (_) {
            if (mounted) setState(() {});
          });
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final startedAt = widget.startedAt;
    if (startedAt == null) return const SizedBox.shrink();
    final elapsed = Duration(
      milliseconds: DateTime.now().millisecondsSinceEpoch - startedAt,
    );
    return Text(
      formatVoiceElapsed(elapsed),
      key: const ValueKey('voice-mode-elapsed'),
      maxLines: 1,
      style: AppTypography.bodySmall.copyWith(
        color: AppColors.of(context).foregroundMuted,
        fontFeatures: const [FontFeature.tabularFigures()],
      ),
    );
  }
}
