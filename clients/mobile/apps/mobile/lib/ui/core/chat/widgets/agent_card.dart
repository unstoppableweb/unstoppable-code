import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/shimmer/shimmer_text.dart';
import 'package:mobile/data/models/chat_content.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/ui/core/chat/content/chat_content_scope.dart';
import 'package:mobile/ui/core/chat/content/chat_image.dart';
import 'package:mobile/ui/core/chat/content/chat_output_text.dart';
import 'package:mobile/ui/core/chat/view_models/tool_call_display.dart';
import 'package:mobile/ui/core/chat/view_models/visible_message_parts.dart';
import 'package:mobile/ui/core/chat/widgets/chat_notice.dart';
import 'package:mobile/ui/core/chat/widgets/step_chevron.dart';
import 'package:mobile/ui/core/chat/widgets/step_words.dart';
import 'package:mobile/ui/core/chat/widgets/thinking_row.dart';
import 'package:mobile/ui/core/chat/widgets/tool_call_row.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/format.dart';
import 'package:mobile/ui/core/status_colors.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/widgets/message_markdown.dart';

class AgentCard extends StatefulWidget {
  const AgentCard({super.key, required this.part});

  final ChatPart part;

  @override
  State<AgentCard> createState() => _AgentCardState();
}

const double _compactWidth = 280;
const Duration _stepsInterval = Duration(milliseconds: 250);

Map<String, ToolCallResult> pairedToolResults(List<ChatPart> parts) {
  final calls = {
    for (final part in parts)
      if (part.kind == 'tool_use') ?part.toolUseId,
  };
  return {
    for (final part in parts)
      if (part.kind == 'tool_result' &&
          calls.contains(part.toolUseId) &&
          (part.toolOutput != null || part.isToolError))
        part.toolUseId!: (
          content: part.toolOutput ?? 'Error',
          isError: part.isToolError,
          fullOutput: part.fullOutput,
        ),
  };
}

String? _words(ChatPart part, String key) => switch (part.data?[key]) {
  final String value when value.trim().isNotEmpty => value,
  _ => null,
};

String? _agentIdOf(ChatPart part) =>
    _words(part, 'agentId') ?? _words(part, 'toolUseId');

String _visiblePrompt(String prompt) => visibleMessageParts(prompt)
    .map(
      (part) => switch (part.kind) {
        VisibleMessagePartKind.text => part.text,
        VisibleMessagePartKind.watcher => [
          '${part.watcherFired?.kind ?? 'Watcher'} watcher has fired',
          if (part.text.isNotEmpty) part.text,
        ].join('\n'),
        VisibleMessagePartKind.steeringRequest => [
          if (part.requestedBy case final sender?)
            'Steering request from $sender',
          part.text,
        ].join('\n'),
        VisibleMessagePartKind.hidden => 'Hidden system instructions',
      },
    )
    .join('\n\n');

class _AgentCardState extends State<AgentCard> {
  bool _expanded = false, _showResult = false, _showPrompt = false;
  ChatContentSource? _source;
  List<ChatPart> _steps = const [];
  Timer? _refresh;

  String? get _agentId => _agentIdOf(widget.part);

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final source = ChatContentScope.maybeOf(context);
    if (source == _source) return;
    if (_expanded) _source?.changes.removeListener(_stepsChanged);
    _source = source;
    if (_expanded) _source?.changes.addListener(_stepsChanged);
    _steps = _readSteps();
  }

  @override
  void didUpdateWidget(AgentCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (_agentIdOf(oldWidget.part) != _agentId) {
      _steps = _readSteps();
    } else if (_expanded) {
      _stepsChanged();
    }
  }

  @override
  void dispose() {
    _refresh?.cancel();
    if (_expanded) _source?.changes.removeListener(_stepsChanged);
    super.dispose();
  }

  List<ChatPart> _readSteps() => switch ((_source, _agentId)) {
    (final source?, final id?) when _expanded => source.agentSteps(id),
    _ => const [],
  };

  void _stepsChanged() {
    _refresh ??= Timer(_stepsInterval, () {
      _refresh = null;
      final steps = _readSteps();
      if (!identical(steps, _steps)) setState(() => _steps = steps);
    });
  }

  void _toggle() {
    setState(() {
      _expanded = !_expanded;
      if (_expanded) {
        _source?.changes.addListener(_stepsChanged);
      } else {
        _source?.changes.removeListener(_stepsChanged);
      }
      _steps = _readSteps();
    });
  }

  Map<String, dynamic> get _data => widget.part.data ?? const {};
  String? _string(String key) => _words(widget.part, key);

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final destructive = StatusColors.of(context).destructive;
    final muted = colors.foregroundSecondary;
    final small = AppTypography.bodySmall.copyWith(color: muted);
    final type = _string('subagentType') ?? 'Agent';
    final description = _string('description');
    final prompt = switch (_string('prompt')) {
      final prompt? => _visiblePrompt(prompt),
      null => null,
    };
    final result = _string('result');
    final running = _data['isRunning'] == true;
    final failed = _data['isError'] == true;
    final background = _data['runInBackground'] == true;
    final preview = description == null
        ? null
        : description.length > 80
        ? '${description.substring(0, 80)}…'
        : description;
    final label =
        '${type.trim().toLowerCase() == 'agent' ? 'Agent' : '$type agent'}'
        '${background ? ' (background)' : ''}';
    final words = StepWords(
      words: Text(
        label,
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: small,
      ),
      detail: preview != null && (!_expanded || prompt == null)
          ? Text(
              preview,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: small.copyWith(color: colors.foregroundMuted),
            )
          : null,
    );

    final header = Semantics(
      button: true,
      expanded: _expanded,
      child: InkWell(
        key: const ValueKey('agent-card-header'),
        onTap: _toggle,
        borderRadius: BorderRadius.circular(AppRadii.sm),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 3),
          child: Row(
            children: [
              SizedBox.square(
                dimension: 16,
                child: Center(
                  child: CanopyIcon(
                    glyph: CanopyGlyph.agent,
                    size: 14,
                    tint: muted,
                  ),
                ),
              ),
              const SizedBox(width: 6),
              Flexible(
                child: running
                    ? Shimmer(
                        key: const ValueKey('agent-card-running'),
                        child: words,
                      )
                    : words,
              ),
              if (failed ? 'Failed' : _string('outcome')
                  case final outcome?) ...[
                const SizedBox(width: 6),
                Text(
                  outcome,
                  style: small.copyWith(color: colors.foregroundMuted),
                ),
              ],
              const SizedBox(width: 4),
              StepChevron(open: _expanded),
            ],
          ),
        ),
      ),
    );
    if (!_expanded) return header;
    return LayoutBuilder(
      builder: (context, constraints) => _expandedCard(
        header,
        compact: constraints.maxWidth < _compactWidth,
        muted: muted,
        small: small,
        destructive: destructive,
        description: description,
        prompt: prompt,
        result: result,
        running: running,
        failed: failed,
      ),
    );
  }

  Widget _expandedCard(
    Widget header, {
    required bool compact,
    required Color muted,
    required TextStyle small,
    required Color destructive,
    required String? description,
    required String? prompt,
    required String? result,
    required bool running,
    required bool failed,
  }) {
    final colors = AppColors.of(context);
    final results = pairedToolResults(_steps);
    final subBlocks = [
      for (final part in _steps)
        if (part.kind != 'tool_result' || !results.containsKey(part.toolUseId))
          part,
    ];
    final configuration = [
      if (_string('model') case final model?) 'Model: $model',
      if (_string('reasoningEffort') case final effort?)
        'Effort: ${effort[0].toUpperCase()}${effort.substring(1)}',
    ];
    final usage = _usageCells(_data['usage']);
    final divider = BorderSide(color: colors.border);
    Widget section(Widget child, {bool top = true}) => Container(
      width: double.infinity,
      padding: EdgeInsets.symmetric(horizontal: compact ? 6 : 10, vertical: 6),
      decoration: BoxDecoration(border: top ? Border(top: divider) : null),
      child: child,
    );
    Widget toggle(String text, VoidCallback onTap, Key key) => InkWell(
      key: key,
      onTap: onTap,
      child: section(
        Text(text, style: AppTypography.compactLabel.copyWith(color: muted)),
      ),
    );
    final sections = <Widget>[
      if (configuration.isNotEmpty)
        Wrap(
          spacing: 12,
          children: [for (final c in configuration) Text(c, style: small)],
        ),
      if (usage.isNotEmpty)
        Wrap(
          key: const ValueKey('agent-card-usage'),
          spacing: 12,
          children: [for (final cell in usage) Text(cell, style: small)],
        ),
      if (subBlocks.isNotEmpty)
        Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            for (final (i, sub) in subBlocks.indexed)
              _SubBlock(
                key: ValueKey('agent-sub-$i'),
                part: sub,
                result: results[sub.toolUseId],
                running: running,
              ),
          ],
        )
      else if (!running && _data['ownSession'] == true)
        Text(
          "This agent's steps aren't available on your phone.",
          key: const ValueKey('agent-card-no-steps'),
          style: small,
        )
      else if (running && description != null)
        Text(description, style: small),
    ];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        header,
        Container(
          key: const ValueKey('agent-card-panel'),
          margin: EdgeInsets.only(left: compact ? 6 : 22, top: 2, bottom: 4),
          clipBehavior: Clip.antiAlias,
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(AppRadii.md),
            color: colors.foreground.withValues(alpha: 0.03),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              for (final (i, child) in sections.indexed)
                section(child, top: i > 0),
              if (result != null) ...[
                toggle(
                  _showResult ? 'Hide result' : 'Show result',
                  () => setState(() => _showResult = !_showResult),
                  const ValueKey('agent-card-result-toggle'),
                ),
                if (_showResult)
                  section(
                    SelectionArea(
                      child: ChatOutputText(
                        text: result,
                        full: widget.part.fullOutput,
                        style: AppTypography.bodySmall.copyWith(
                          color: failed ? destructive : muted,
                        ),
                      ),
                    ),
                  ),
              ],
              if (prompt != null) ...[
                toggle(
                  _showPrompt ? 'Hide prompt' : 'Show prompt',
                  () => setState(() => _showPrompt = !_showPrompt),
                  const ValueKey('agent-card-prompt-toggle'),
                ),
                if (_showPrompt) section(SelectableText(prompt, style: small)),
              ],
            ],
          ),
        ),
      ],
    );
  }
}

List<String> _usageCells(Object? value) {
  if (value is! Map) return const [];
  num count(String key) => switch (value[key]) {
    final num n when n.isFinite => n,
    _ => 0,
  };
  final output = count('outputTokens');
  final tools = count('toolUses').toInt();
  final duration = count('durationMs');
  final model = value['model'];
  return [
    if (output > 0) '${formatCompact(output)} output',
    if (tools > 0) tools == 1 ? '1 tool use' : '$tools tool uses',
    if (duration > 0) formatDuration(duration),
    if (model is String && model.isNotEmpty) model,
  ];
}

class _SubBlock extends StatelessWidget {
  const _SubBlock({
    super.key,
    required this.part,
    required this.running,
    this.result,
  });

  final ChatPart part;
  final bool running;

  final ToolCallResult? result;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return switch (part.kind) {
      'text' => Padding(
        padding: const EdgeInsets.symmetric(vertical: 3),
        child: MessageMarkdown(
          text: part.data?['text'] as String? ?? '',
          style: AppTypography.bodySmall.copyWith(color: colors.foreground),
          selectable: true,
        ),
      ),
      'thinking' => ThinkingRow(part: part),
      'tool_use' when isAgentSpawn(part) => AgentCard(
        part: agentPartOfSpawn(
          part,
          result: result ?? embeddedToolResult(part),
          running: running && result == null,
        ),
      ),
      'tool_use' => ToolCallRow(
        part: part,
        result: result ?? embeddedToolResult(part),
        pending: running,
      ),
      'tool_result' when part.toolOutput != null => Padding(
        padding: const EdgeInsets.symmetric(vertical: 3),
        child: SelectionArea(
          child: ChatOutputText(
            text: part.toolOutput ?? '',
            full: part.fullOutput,
            style: AppTypography.bodySmall.copyWith(
              color: part.isToolError
                  ? StatusColors.of(context).destructive
                  : colors.foregroundSecondary,
            ),
          ),
        ),
      ),
      'agent' => AgentCard(part: part),
      'notice' => ChatNotice(part: part),
      'image' => ChatImage(part: part),
      _ => const SizedBox.shrink(),
    };
  }
}
