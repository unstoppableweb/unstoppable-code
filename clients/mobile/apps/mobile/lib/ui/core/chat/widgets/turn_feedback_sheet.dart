import 'package:flutter/material.dart';
import 'package:mobile/data/models/turn_feedback.dart';

final class TurnFeedbackDetail {
  const TurnFeedbackDetail({this.reason, this.comment});

  final TurnFeedbackReason? reason;
  final String? comment;
}

Future<TurnFeedbackDetail?> showTurnFeedbackSheet(
  BuildContext context, {
  Future<bool> Function(TurnFeedbackDetail detail)? onSubmit,
}) {
  return showModalBottomSheet<TurnFeedbackDetail>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    showDragHandle: true,
    builder: (sheetContext) => Padding(
      padding: EdgeInsets.only(
        bottom: MediaQuery.viewInsetsOf(sheetContext).bottom,
      ),
      child: _TurnFeedbackSheetBody(onSubmit: onSubmit),
    ),
  );
}

class _TurnFeedbackSheetBody extends StatefulWidget {
  const _TurnFeedbackSheetBody({this.onSubmit});

  final Future<bool> Function(TurnFeedbackDetail detail)? onSubmit;

  @override
  State<_TurnFeedbackSheetBody> createState() => _TurnFeedbackSheetBodyState();
}

class _TurnFeedbackSheetBodyState extends State<_TurnFeedbackSheetBody> {
  TurnFeedbackReason? _reason;
  final TextEditingController _commentController = TextEditingController();
  bool _submitting = false;
  bool _submitFailed = false;

  @override
  void initState() {
    super.initState();
    _commentController.addListener(_onCommentChanged);
  }

  @override
  void dispose() {
    _commentController.removeListener(_onCommentChanged);
    _commentController.dispose();
    super.dispose();
  }

  void _onCommentChanged() => setState(() {});

  Future<void> _submit() async {
    final comment = _commentController.text.trim();
    final detail = TurnFeedbackDetail(
      reason: _reason,
      comment: comment.isEmpty ? null : comment,
    );
    final onSubmit = widget.onSubmit;
    if (onSubmit == null) {
      Navigator.of(context).pop(detail);
      return;
    }

    setState(() {
      _submitting = true;
      _submitFailed = false;
    });
    bool accepted;
    try {
      accepted = await onSubmit(detail);
    } catch (_) {
      accepted = false;
    }
    if (!mounted) return;
    if (accepted) {
      Navigator.of(context).pop(detail);
      return;
    }
    setState(() {
      _submitting = false;
      _submitFailed = true;
    });
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final canSubmit =
        _reason != null || _commentController.text.trim().isNotEmpty;

    return SingleChildScrollView(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('What went wrong?', style: theme.textTheme.titleMedium),
            const SizedBox(height: 4),
            Text(
              'Optional, but it helps us fix it faster.',
              style: theme.textTheme.bodyMedium?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: 16),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                for (final reason in TurnFeedbackReason.values)
                  ChoiceChip(
                    label: Text(turnFeedbackReasonLabel(reason)),
                    selected: _reason == reason,
                    onSelected: (selected) => setState(() {
                      _reason = selected ? reason : null;
                    }),
                  ),
              ],
            ),
            const SizedBox(height: 16),
            TextField(
              key: const ValueKey('turn-feedback-comment'),
              controller: _commentController,
              enabled: !_submitting,
              autofocus: true,
              maxLines: 4,
              maxLength: maxTurnFeedbackCommentLength,
              textInputAction: TextInputAction.newline,
              decoration: const InputDecoration(
                hintText: 'Add a comment (optional)',
                border: OutlineInputBorder(),
              ),
            ),
            if (_submitFailed) ...[
              const SizedBox(height: 8),
              Text(
                'Could not submit feedback. Please try again.',
                style: theme.textTheme.bodyMedium?.copyWith(
                  color: theme.colorScheme.error,
                ),
              ),
            ],
            const SizedBox(height: 8),
            Row(
              mainAxisAlignment: MainAxisAlignment.end,
              children: [
                TextButton(
                  onPressed: _submitting
                      ? null
                      : () => Navigator.of(context).pop(),
                  child: const Text('Skip'),
                ),
                const SizedBox(width: 8),
                FilledButton(
                  key: const ValueKey('turn-feedback-submit'),
                  onPressed: canSubmit && !_submitting ? _submit : null,
                  child: const Text('Submit'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
