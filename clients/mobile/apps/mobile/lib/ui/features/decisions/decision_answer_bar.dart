import 'dart:async';

import 'package:computer_connect_core/computer_connect_core.dart';
import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/button/canopy_button.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/text-field/canopy_text_field.dart';
import 'package:mobile/ui/core/chat/widgets/draft_option_sheet.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/motion.dart';
import 'package:mobile/ui/core/typography.dart';

import 'decision_rules.dart';
import 'decision_text.dart';

const decisionNoteLimit = 2000;

class DecisionAnswerBar extends StatelessWidget {
  const DecisionAnswerBar({
    super.key,
    required this.decision,
    required this.picks,
    required this.note,
    required this.botName,
    required this.now,
    required this.onNote,
    required this.onAnswer,
  });

  final DecisionView decision;
  final Map<String, String> picks;
  final String note;
  final String botName;
  final DateTime Function() now;
  final ValueChanged<String> onNote;
  final ValueChanged<DecisionAnswerView>? onAnswer;

  void _answer(DecisionAnswerView answer) {
    unawaited(AppHaptic.medium.play());
    onAnswer?.call(answer);
  }

  Future<void> _snooze(BuildContext context) async {
    final at = now();
    final chosen = await showDraftOptionSheet(
      context,
      title: 'Snooze',
      keyPrefix: 'decision-snooze',
      options: [
        for (final choice in SnoozeChoice.values)
          (
            id: choice.name,
            name: snoozeText(choice),
            icon: const CanopyIcon(glyph: CanopyGlyph.clockSnooze, size: 14),
            subtitle: whenText(context, snoozeUntil(choice, at), at),
          ),
      ],
    );
    if (chosen == null) return;
    final until = snoozeUntil(SnoozeChoice.values.byName(chosen), now());
    _answer(
      DecisionAnswerView.snooze(
        untilMs: until.millisecondsSinceEpoch,
        note: noteOrNull(note),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final enabled = onAnswer != null;
    final changed = changedPicks(decision, picks).isNotEmpty;
    final written = noteOrNull(note);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (written != null)
          Padding(
            padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
            child: Text(
              'Note: $written',
              key: const ValueKey('decision-note-preview'),
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: AppTypography.bodySmall.copyWith(
                color: colors.foregroundSecondary,
              ),
            ),
          ),
        CanopyButton(
          key: const ValueKey('decision-approve'),
          label: changed ? 'Approve with my changes' : 'Approve as recommended',
          expand: true,
          onPressed: enabled
              ? () => _answer(approvalOf(decision, picks, note))
              : null,
        ),
        const SizedBox(height: 4),
        Wrap(
          alignment: WrapAlignment.spaceEvenly,
          children: [
            if (decision.state != DecisionState.held)
              CanopyButton(
                key: const ValueKey('decision-hold'),
                label: 'Hold',
                glyph: CanopyGlyph.circlePause,
                variant: CanopyButtonVariant.inline,
                foregroundColor: colors['fg-accent'],
                onPressed: enabled
                    ? () => _answer(
                        DecisionAnswerView.hold(note: noteOrNull(note)),
                      )
                    : null,
              ),
            CanopyButton(
              key: const ValueKey('decision-snooze'),
              label: 'Snooze',
              glyph: CanopyGlyph.clockSnooze,
              variant: CanopyButtonVariant.inline,
              foregroundColor: colors['fg-accent'],
              onPressed: enabled ? () => unawaited(_snooze(context)) : null,
            ),
            CanopyButton(
              key: const ValueKey('decision-note'),
              label: written == null ? 'Add note' : 'Edit note',
              glyph: CanopyGlyph.noteText,
              variant: CanopyButtonVariant.inline,
              foregroundColor: colors['fg-accent'],
              onPressed: () => unawaited(
                showDecisionNoteSheet(
                  context,
                  note: note,
                  botName: botName,
                  onChanged: onNote,
                ),
              ),
            ),
          ],
        ),
      ],
    );
  }
}

Future<void> showDecisionNoteSheet(
  BuildContext context, {
  required String note,
  required String botName,
  required ValueChanged<String> onChanged,
}) => showModalBottomSheet<void>(
  context: context,
  isScrollControlled: true,
  useSafeArea: true,
  showDragHandle: true,
  builder: (context) =>
      _NoteSheet(note: note, botName: botName, onChanged: onChanged),
);

class _NoteSheet extends StatefulWidget {
  const _NoteSheet({
    required this.note,
    required this.botName,
    required this.onChanged,
  });

  final String note;
  final String botName;
  final ValueChanged<String> onChanged;

  @override
  State<_NoteSheet> createState() => _NoteSheetState();
}

class _NoteSheetState extends State<_NoteSheet> {
  late final _text = TextEditingController(text: widget.note);

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Padding(
    padding: EdgeInsets.fromLTRB(
      16,
      0,
      16,
      16 + MediaQuery.viewInsetsOf(context).bottom,
    ),
    child: SingleChildScrollView(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        spacing: 12,
        children: [
          Text(
            'Note for ${widget.botName}',
            style: AppTypography.sectionHeading.copyWith(
              color: AppColors.of(context).foreground,
            ),
          ),
          CanopyTextField(
            key: const ValueKey('decision-note-field'),
            controller: _text,
            hintText: 'Anything ${widget.botName} should know (optional)',
            autofocus: true,
            minLines: 3,
            maxLines: 8,
            maxLength: decisionNoteLimit,
            onChanged: widget.onChanged,
          ),
          CanopyButton(
            key: const ValueKey('decision-note-done'),
            label: 'Done',
            expand: true,
            onPressed: () => Navigator.of(context).pop(),
          ),
        ],
      ),
    ),
  );
}
