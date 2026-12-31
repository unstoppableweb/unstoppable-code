import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_mini_button.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';

import 'decision_text.dart';
import 'decisions_inbox.dart';

class DecisionSendNotices extends StatelessWidget {
  const DecisionSendNotices({
    super.key,
    required this.inbox,
    required this.onReview,
    this.currentId,
  });

  final DecisionsInbox inbox;
  final String? currentId;
  final ValueChanged<String> onReview;

  static int _rank(DecisionSend send, String? currentId) =>
      send.decisionId == currentId
      ? 0
      : switch (send.phase) {
          DecisionSendPhase.undoable => 1,
          DecisionSendPhase.sending ||
          DecisionSendPhase.checking ||
          DecisionSendPhase.sent => 3,
          _ => 2,
        };

  @override
  Widget build(BuildContext context) {
    final sends = [
      for (var rank = 0; rank <= 3; rank++)
        ...inbox.sends.where((send) => _rank(send, currentId) == rank),
    ];
    if (sends.isEmpty) return const SizedBox.shrink();
    final largeText = MediaQuery.textScalerOf(context).scale(1) > 1.5;
    final notices = Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: 8,
      children: [
        for (final send in sends)
          KeyedSubtree(
            key: ValueKey('decision-send-${send.decisionId}'),
            child: _SendNotice(
              inbox: inbox,
              send: send,
              onReview: send.decisionId == currentId
                  ? null
                  : () => onReview(send.decisionId),
            ),
          ),
      ],
    );
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: ConstrainedBox(
        constraints: BoxConstraints(
          maxHeight:
              MediaQuery.sizeOf(context).height * (largeText ? 0.4 : 0.3),
        ),
        child: SingleChildScrollView(
          key: const ValueKey('decision-sends'),
          child: notices,
        ),
      ),
    );
  }
}

class _SendNotice extends StatelessWidget {
  const _SendNotice({
    required this.inbox,
    required this.send,
    required this.onReview,
  });

  final DecisionsInbox inbox;
  final DecisionSend send;
  final VoidCallback? onReview;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final id = send.decisionId;
    final decision = inbox.decision(id);
    final text = sendText(
      send,
      botName: inbox.source.bot(send.request.botId)?.name ?? 'the Bot',
      computerName: inbox.computerName,
      online: inbox.online,
      decision: decision,
    );
    final (glyph, tint) = switch (send.phase) {
      DecisionSendPhase.sent => (
        CanopyGlyph.circleCheck,
        colors['fg-positive'],
      ),
      DecisionSendPhase.undoable ||
      DecisionSendPhase.sending ||
      DecisionSendPhase.checking => (
        CanopyGlyph.clock,
        colors.foregroundSecondary,
      ),
      _ => (CanopyGlyph.exclamationTriangle, colors['fg-attention']),
    };
    final review = decision == null ? null : onReview;
    final actions = switch (send.phase) {
      DecisionSendPhase.undoable => [
        CanopyMiniButton(
          key: const ValueKey('decision-undo'),
          label: 'Undo',
          onPressed: () {
            unawaited(AppHaptic.selection.play());
            inbox.undo(id);
            onReview?.call();
          },
        ),
      ],
      DecisionSendPhase.sending ||
      DecisionSendPhase.checking ||
      DecisionSendPhase.sent => const <Widget>[],
      DecisionSendPhase.notSent => [
        if (review != null)
          CanopyMiniButton(label: 'Review', onPressed: review),
        CanopyMiniButton(
          key: const ValueKey('decision-retry'),
          label: 'Try again',
          onPressed: () => inbox.retry(id),
        ),
        CanopyMiniButton(label: 'Dismiss', onPressed: () => inbox.dismiss(id)),
      ],
      DecisionSendPhase.unconfirmed => [
        CanopyMiniButton(
          key: const ValueKey('decision-check'),
          label: 'Check again',
          onPressed: () => inbox.retry(id),
        ),
        if (decision == null)
          CanopyMiniButton(
            label: 'Dismiss',
            onPressed: () => inbox.dismiss(id),
          ),
      ],
      DecisionSendPhase.changed ||
      DecisionSendPhase.refused ||
      DecisionSendPhase.gone => [
        if (review != null)
          CanopyMiniButton(label: 'Review', onPressed: review),
        CanopyMiniButton(label: 'Dismiss', onPressed: () => inbox.dismiss(id)),
      ],
    };
    final muted = AppTypography.bodySmall.copyWith(
      color: colors.foregroundSecondary,
    );
    final stacked =
        actions.length > 1 || MediaQuery.textScalerOf(context).scale(1) > 1.5;
    return CanopyCard(
      radius: AppRadii.xl,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 10, 8, 10),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              spacing: 10,
              children: [
                ExcludeSemantics(
                  child: CanopyIcon(glyph: glyph, size: 20, tint: tint),
                ),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Semantics(
                        liveRegion: true,
                        child: Text(
                          text.state,
                          style: AppTypography.sectionLabel.copyWith(
                            color: colors.foreground,
                          ),
                        ),
                      ),
                      if (text.explanation case final explanation?)
                        Text(explanation, style: muted),
                      if (onReview != null)
                        Text(
                          send.decision.title,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: muted,
                        ),
                      if (send.phase == DecisionSendPhase.undoable)
                        _Countdown(until: send.sendsAt, now: inbox.now),
                    ],
                  ),
                ),
                if (!stacked) ...actions,
              ],
            ),
            if (stacked && actions.isNotEmpty)
              Wrap(alignment: WrapAlignment.end, children: actions),
          ],
        ),
      ),
    );
  }
}

class _Countdown extends StatefulWidget {
  const _Countdown({required this.until, required this.now});

  final DateTime until;
  final DateTime Function() now;

  @override
  State<_Countdown> createState() => _CountdownState();
}

class _CountdownState extends State<_Countdown> {
  late final Timer _timer = Timer.periodic(
    const Duration(milliseconds: 500),
    (_) => setState(() {}),
  );

  @override
  void initState() {
    super.initState();
    _timer;
  }

  @override
  void dispose() {
    _timer.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final left = widget.until.difference(widget.now()).inMilliseconds;
    final seconds = (left / 1000).ceil().clamp(1, 5);
    return ExcludeSemantics(
      child: Text(
        'Sends in $seconds s',
        style: AppTypography.bodySmall.copyWith(
          color: AppColors.of(context).foregroundSecondary,
          fontFeatures: [
            ...AppTypography.features,
            const FontFeature.tabularFigures(),
          ],
        ),
      ),
    );
  }
}
