import 'dart:async';

import 'package:flutter/material.dart';
import 'package:provider/provider.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/settings-list/canopy_settings_row.dart';
import 'package:mobile/data/models/feedback_report.dart';
import 'package:mobile/data/repositories/feedback_report_repository.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/services/app_build_info.dart';

const String _genericSubmitErrorMessage =
    'Could not send your feedback. Please try again.';

String _reportTypeLabel(FeedbackReportType type) => switch (type) {
  FeedbackReportType.bug => 'Bug',
  FeedbackReportType.idea => 'Idea',
};

String _reportTypeHelper(FeedbackReportType type) => switch (type) {
  FeedbackReportType.bug => 'Something is broken or not working as expected.',
  FeedbackReportType.idea =>
    'A suggestion, feature request, or general feedback.',
};

enum FeedbackSheetOutcome { submitted, dismissed }

Future<FeedbackSheetOutcome> showFeedbackReportSheet(
  BuildContext context, {
  String? source,
}) async {
  final repository = context.read<FeedbackReportRepository>();

  final result = await showModalBottomSheet<FeedbackReportResult>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (sheetContext) => Padding(
      padding: EdgeInsets.only(
        bottom: MediaQuery.viewInsetsOf(sheetContext).bottom,
      ),
      child: _FeedbackReportSheetBody(repository: repository, source: source),
    ),
  );

  if (result == null) return FeedbackSheetOutcome.dismissed;
  if (context.mounted) {
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text('Thanks! Filed as ${result.issueIdentifier}.')),
    );
  }
  return FeedbackSheetOutcome.submitted;
}

class _FeedbackReportSheetBody extends StatefulWidget {
  const _FeedbackReportSheetBody({required this.repository, this.source});

  final FeedbackReportRepository repository;
  final String? source;

  @override
  State<_FeedbackReportSheetBody> createState() =>
      _FeedbackReportSheetBodyState();
}

class _FeedbackReportSheetBodyState extends State<_FeedbackReportSheetBody> {
  FeedbackReportType _type = FeedbackReportType.bug;
  final TextEditingController _descriptionController = TextEditingController();
  bool _submitting = false;
  String? _error;

  AppBuildInfo? _buildInfo;

  @override
  void initState() {
    super.initState();
    _descriptionController.addListener(_onDescriptionChanged);
    unawaited(_loadBuildInfo());
  }

  Future<void> _loadBuildInfo() async {
    try {
      final info = await AppBuildInfo.load();
      if (!mounted) return;
      setState(() => _buildInfo = info);
    } catch (_) {}
  }

  @override
  void dispose() {
    _descriptionController.removeListener(_onDescriptionChanged);
    _descriptionController.dispose();
    super.dispose();
  }

  void _onDescriptionChanged() => setState(() {});

  Future<void> _submit() async {
    final description = _descriptionController.text.trim();
    if (description.isEmpty || _submitting) return;

    setState(() {
      _submitting = true;
      _error = null;
    });

    try {
      final result = await widget.repository.submit(
        type: _type,
        description: description,
        context: <String, dynamic>{
          ...?_buildInfo?.toContext(),
          'source': ?widget.source,
        },
      );
      if (!mounted) return;
      if (result.issueIdentifier.trim().isEmpty) {
        setState(() {
          _submitting = false;
          _error = _genericSubmitErrorMessage;
        });
        return;
      }
      Navigator.of(context).pop(result);
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _submitting = false;
        _error = presentableErrorMessage(error) ?? _genericSubmitErrorMessage;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final canSubmit =
        !_submitting && _descriptionController.text.trim().isNotEmpty;
    final error = _error;
    final buildInfo = _buildInfo;
    final contextLine = buildInfo
        ?.toContext()
        .entries
        .map((entry) => '${entry.key}: ${entry.value}')
        .join(' · ');

    return SingleChildScrollView(
      key: const ValueKey('feedback-report-sheet'),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('Feedback', style: theme.textTheme.titleMedium),
            const SizedBox(height: 4),
            Text(
              'Report a bug or share an idea.',
              style: theme.textTheme.bodyMedium?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: 16),
            SegmentedButton<FeedbackReportType>(
              segments: [
                for (final type in FeedbackReportType.values)
                  ButtonSegment(
                    value: type,
                    label: Text(_reportTypeLabel(type)),
                  ),
              ],
              selected: {_type},
              onSelectionChanged: _submitting
                  ? null
                  : (selection) => setState(() => _type = selection.first),
            ),
            const SizedBox(height: 4),
            Text(
              _reportTypeHelper(_type),
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: 16),
            TextField(
              key: const ValueKey('feedback-report-description'),
              controller: _descriptionController,
              enabled: !_submitting,
              autofocus: true,
              maxLines: 5,
              maxLength: maxFeedbackDescriptionLength,
              decoration: const InputDecoration(
                hintText: 'What happened, or what would help?',
                border: OutlineInputBorder(),
              ),
            ),
            if (contextLine != null) ...[
              const SizedBox(height: 4),
              Text(
                contextLine,
                style: theme.textTheme.labelSmall?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ],
            if (error != null) ...[
              const SizedBox(height: 12),
              Text(
                error,
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.error,
                ),
              ),
            ],
            const SizedBox(height: 16),
            Row(
              mainAxisAlignment: MainAxisAlignment.end,
              children: [
                TextButton(
                  onPressed: _submitting
                      ? null
                      : () => Navigator.of(context).pop(),
                  child: const Text('Cancel'),
                ),
                const SizedBox(width: 8),
                FilledButton(
                  key: const ValueKey('feedback-report-submit'),
                  onPressed: canSubmit ? () => unawaited(_submit()) : null,
                  child: _submitting
                      ? const SizedBox(
                          width: 20,
                          height: 20,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : const Text('Submit'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class SendFeedbackTile extends StatelessWidget {
  const SendFeedbackTile({super.key});

  @override
  Widget build(BuildContext context) {
    return CanopySettingsRow(
      key: const ValueKey('send-feedback-tile'),
      glyph: CanopyGlyph.bubbleText,
      title: 'Send feedback',
      trailing: const CanopySettingsChevron(),
      onTap: () => unawaited(showFeedbackReportSheet(context)),
    );
  }
}
