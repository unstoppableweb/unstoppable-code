import 'package:flutter/material.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/ui/core/typography.dart';

class PendingQuestionCard extends StatefulWidget {
  const PendingQuestionCard({
    super.key,
    required this.request,
    required this.onSubmit,
    required this.onDismiss,
  });

  final AskUserQuestionState request;

  final void Function(List<AskUserQuestionAnswer> answers)? onSubmit;
  final VoidCallback onDismiss;

  @override
  State<PendingQuestionCard> createState() => _PendingQuestionCardState();
}

class _PendingQuestionCardState extends State<PendingQuestionCard> {
  final Map<int, Set<int>> _selected = {};
  final Set<int> _otherSelected = {};
  final Map<int, TextEditingController> _otherText = {};

  @override
  void dispose() {
    for (final controller in _otherText.values) {
      controller.dispose();
    }
    super.dispose();
  }

  TextEditingController _otherControllerFor(int index) =>
      _otherText.putIfAbsent(index, TextEditingController.new);

  String? _otherTextFor(int index) {
    if (!_otherSelected.contains(index)) return null;
    final text = _otherText[index]?.text.trim();
    return text == null || text.isEmpty ? null : text;
  }

  bool get _canSubmit {
    if (widget.request.questions.isEmpty) return false;
    for (final (index, question) in widget.request.questions.indexed) {
      if (question.options.isEmpty && !question.allowOther) continue;
      final hasOption = (_selected[index] ?? const <int>{}).isNotEmpty;
      if (!hasOption && _otherTextFor(index) == null) return false;
    }
    return true;
  }

  List<AskUserQuestionAnswer> _buildAnswers() => [
    for (final (index, question) in widget.request.questions.indexed)
      AskUserQuestionAnswer(
        questionId: question.id,
        question: question.question,
        selectedOptions: [
          for (final (optionIndex, option) in question.options.indexed)
            if ((_selected[index] ?? const <int>{}).contains(optionIndex))
              option,
        ],
        freeformText: _otherTextFor(index),
      ),
  ];

  void _toggleOption(int index, AskUserQuestion question, int option) {
    setState(() {
      final selections = _selected.putIfAbsent(index, () => <int>{});
      if (question.multiSelect) {
        if (!selections.remove(option)) selections.add(option);
      } else {
        selections
          ..clear()
          ..add(option);
        _otherSelected.remove(index);
      }
    });
  }

  void _toggleOther(int index, AskUserQuestion question) {
    setState(() {
      if (!_otherSelected.remove(index)) _otherSelected.add(index);
      if (!question.multiSelect) _selected[index]?.clear();
    });
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final requestId = widget.request.requestId;
    return Container(
      margin: const EdgeInsets.only(top: 8, bottom: 4),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: theme.colorScheme.primary),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          for (final (index, question) in widget.request.questions.indexed)
            Container(
              margin: EdgeInsets.only(top: index > 0 ? 12 : 0),
              padding: EdgeInsets.only(top: index > 0 ? 12 : 0),
              decoration: index > 0
                  ? BoxDecoration(
                      border: Border(
                        top: BorderSide(color: theme.dividerColor),
                      ),
                    )
                  : null,
              child: _QuestionBlock(
                requestId: requestId,
                index: index,
                question: question,
                selected: _selected[index] ?? const <int>{},
                otherSelected: _otherSelected.contains(index),
                otherController: _otherControllerFor(index),
                onToggleOption: (option) =>
                    _toggleOption(index, question, option),
                onToggleOther: () => _toggleOther(index, question),
                onOtherChanged: () => setState(() {}),
              ),
            ),
          const SizedBox(height: 12),
          Row(
            children: [
              FilledButton(
                key: ValueKey('question-submit-$requestId'),
                onPressed: _canSubmit && widget.onSubmit != null
                    ? () => widget.onSubmit?.call(_buildAnswers())
                    : null,
                child: const Text('Submit'),
              ),
              const SizedBox(width: 8),
              TextButton(
                key: ValueKey('question-dismiss-$requestId'),
                onPressed: widget.onDismiss,
                child: const Text('Dismiss'),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _QuestionBlock extends StatelessWidget {
  const _QuestionBlock({
    required this.requestId,
    required this.index,
    required this.question,
    required this.selected,
    required this.otherSelected,
    required this.otherController,
    required this.onToggleOption,
    required this.onToggleOther,
    required this.onOtherChanged,
  });

  final String requestId;
  final int index;
  final AskUserQuestion question;
  final Set<int> selected;
  final bool otherSelected;
  final TextEditingController otherController;
  final ValueChanged<int> onToggleOption;
  final VoidCallback onToggleOther;
  final VoidCallback onOtherChanged;

  int get _otherValue => question.options.length;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final rows = <Widget>[
      for (final (optionIndex, option) in question.options.indexed)
        _ChoiceRow(
          value: optionIndex,
          multiSelect: question.multiSelect,
          checked: selected.contains(optionIndex),
          label: option,
          description: optionIndex < question.optionDescriptions.length
              ? question.optionDescriptions[optionIndex]
              : null,
          onToggle: () => onToggleOption(optionIndex),
        ),
      if (question.allowOther) ...[
        _ChoiceRow(
          value: _otherValue,
          multiSelect: question.multiSelect,
          checked: otherSelected,
          label: 'Other',
          muted: true,
          onToggle: onToggleOther,
        ),
        if (otherSelected)
          Padding(
            padding: const EdgeInsets.only(left: 4, top: 2, bottom: 4),
            child: TextField(
              key: ValueKey('question-other-field-$requestId-$index'),
              controller: otherController,
              obscureText: question.secret,
              minLines: question.secret ? 1 : 3,
              maxLines: question.secret ? 1 : 6,
              onChanged: (_) => onOtherChanged(),
              decoration: const InputDecoration(
                isDense: true,
                border: OutlineInputBorder(),
                hintText: 'Type your answer…',
              ),
            ),
          ),
      ],
    ];

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        if (question.header case final header?)
          Padding(
            padding: const EdgeInsets.only(bottom: 2),
            child: Text(
              header,
              style: theme.textTheme.labelSmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
          ),
        Padding(
          padding: const EdgeInsets.only(bottom: 6),
          child: Text(
            question.question,
            style: theme.textTheme.bodyMedium?.copyWith(
              fontWeight: AppTypography.emphasisWeight,
              fontVariations: AppTypography.emphasisVariations,
            ),
          ),
        ),
        if (question.multiSelect)
          ...rows
        else
          RadioGroup<int>(
            groupValue: otherSelected ? _otherValue : selected.firstOrNull,
            onChanged: (value) {
              if (value == null) return;
              if (value == _otherValue) {
                onToggleOther();
              } else {
                onToggleOption(value);
              }
            },
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: rows,
            ),
          ),
      ],
    );
  }
}

class _ChoiceRow extends StatelessWidget {
  const _ChoiceRow({
    required this.value,
    required this.multiSelect,
    required this.checked,
    required this.label,
    required this.onToggle,
    this.description,
    this.muted = false,
  });

  final int value;
  final bool multiSelect;
  final bool checked;
  final String label;
  final String? description;
  final bool muted;
  final VoidCallback onToggle;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return InkWell(
      onTap: onToggle,
      borderRadius: BorderRadius.circular(8),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 4),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SizedBox(
              width: 32,
              height: 32,
              child: multiSelect
                  ? Checkbox(
                      value: checked,
                      visualDensity: VisualDensity.compact,
                      onChanged: (_) => onToggle(),
                    )
                  : Radio<int>(value: value),
            ),
            const SizedBox(width: 4),
            Expanded(
              child: Padding(
                padding: const EdgeInsets.only(top: 5, bottom: 5),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      label,
                      style: theme.textTheme.bodyMedium?.copyWith(
                        color: muted
                            ? theme.colorScheme.onSurfaceVariant
                            : theme.colorScheme.onSurface,
                      ),
                    ),
                    if (description case final text? when text.isNotEmpty)
                      Text(
                        text,
                        style: theme.textTheme.labelSmall?.copyWith(
                          color: theme.colorScheme.onSurfaceVariant,
                        ),
                      ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
