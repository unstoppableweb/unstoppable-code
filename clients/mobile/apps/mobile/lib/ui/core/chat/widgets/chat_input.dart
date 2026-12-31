import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:mobile/core/design-system/composer/canopy_composer_action.dart';
import 'package:mobile/core/design-system/composer/canopy_composer_action_sheet.dart';
import 'package:mobile/core/design-system/composer/canopy_composer_actions_button.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/composer/canopy_composer_primary_slot.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/chat/view_models/composer_command_menu.dart';
import 'package:mobile/ui/core/chat/view_models/composer_menu_controller.dart';
import 'package:mobile/ui/core/chat/view_models/composer_plugins_controller.dart';
import 'package:mobile/ui/core/chat/view_models/prompt_suggestion.dart';
import 'package:mobile/ui/core/chat/view_models/voice_dictation_controller.dart';

import 'package:mobile/ui/core/chat/widgets/composer_command_list.dart';
import 'package:mobile/ui/core/chat/widgets/composer_controls.dart';
import 'package:mobile/ui/core/chat/widgets/composer_plugins_sheet.dart';
import 'package:mobile/ui/core/chat/widgets/composer_plan_chip.dart';
import 'package:mobile/ui/core/chat/widgets/prompt_suggestion_hint.dart';
import 'package:mobile/ui/core/chat/widgets/voice_dictation_button.dart';

const String kComposerAttachmentLimitReason = 'Up to 8 attachments per message';

enum ChatAttachmentSource { camera, photoLibrary, files }

class ChatInputAttachments {
  const ChatInputAttachments({
    required this.listenable,
    required this.strip,
    required this.hasAttachments,
    this.hasSendableAttachments,
    required this.canAdd,
    required this.canSend,
    required this.onAttach,
  });

  final Listenable listenable;
  final Widget strip;

  final bool Function() hasAttachments;

  final bool Function()? hasSendableAttachments;
  final bool Function() canAdd;
  final bool Function() canSend;
  final ValueChanged<ChatAttachmentSource> onAttach;
}

class ChatInput extends StatelessWidget {
  const ChatInput({
    super.key,
    required this.controller,
    required this.sending,
    required this.onSend,
    this.enabled = true,
    this.voiceEnabled,
    this.actionsEnabled,
    this.controls,
    this.voice,
    this.voiceModeButton,
    this.voiceModeRow,
    this.attachments,
    this.attachmentsUnavailableReason,
    this.plugins,
    this.planMode,
    this.commands,
    this.hintText,
    this.promptSuggestion,
    this.autofocus = false,
    this.header,
    this.attachedHeader,
    this.watchers,
  }) : assert(header == null || attachedHeader == null);

  static const double _inset = 4;
  static const double _borderWidth = 1;
  static const double _cornerRadius =
      CanopyComposerAction.touchTarget / 2 + _inset + _borderWidth;

  static const double attachedHeaderOverlap = _cornerRadius;

  final TextEditingController controller;
  final bool sending;
  final VoidCallback onSend;

  final bool enabled;

  final bool? voiceEnabled;

  final bool? actionsEnabled;

  final ComposerControlsData? controls;

  final VoiceDictationController? voice;

  final Widget? voiceModeButton;

  final Widget? voiceModeRow;

  final ChatInputAttachments? attachments;

  final String? attachmentsUnavailableReason;

  final ComposerPluginsSource? plugins;

  final PlanModeControl? planMode;

  PlanModeControl? get _planMode => controls?.planMode ?? planMode;

  final ComposerCommandSource? commands;

  final String? hintText;

  final String? promptSuggestion;

  final bool autofocus;

  final Widget? header;

  final Widget? attachedHeader;

  final Widget? watchers;

  List<ComposerAction> _actions(
    BuildContext context,
    ValueListenable<ComposerControlsData?> live,
  ) {
    final controls = this.controls;
    final attachments = this.attachments;
    final plugins = this.plugins;
    final plan = _planMode;
    return [
      if (plugins != null)
        ComposerAction(
          name: 'plugins',
          description: plugins.readOnlyReason == null
              ? 'Choose plugins and skills for this chat'
              : 'Browse plugins and skills for this chat',
          onRun: () => unawaited(showComposerPluginsSheet(context, plugins)),
        ),
      if (attachments != null)
        ComposerAction(
          name: 'attach',
          description: 'Add an attachment to the draft',
          onRun: () => _openActions(context),
          disabledReason:
              attachmentsUnavailableReason ??
              (attachments.canAdd()
                  ? null
                  : 'This message has the most attachments it can hold.'),
        ),
      if (controls != null) ...[
        if (controls.onSelectModel != null)
          ComposerAction(
            name: 'model',
            description: 'Choose the model for this chat',
            onRun: () => unawaited(
              showComposerModelPicker(context, ValueNotifier(controls)),
            ),
          ),
        if (controls.effort != null)
          ComposerAction(
            name: 'thinking',
            description: 'Choose the effort level',
            onRun: () => unawaited(showComposerEffortSheet(context, live)),
          ),
      ],
      if (plan != null)
        ComposerAction(
          name: 'plan',
          description: 'Toggle plan mode',
          onRun: plan.onToggle,
        ),
      if (controls != null)
        ComposerAction(
          name: 'fast',
          description: 'Toggle Fast mode',
          onRun: controls.onToggleFast,
          disabledReason: !controls.supportsFastMode
              ? 'Speed options are available for Codex models.'
              : !controls.canToggleFast
              ? 'Ultra fast is on. Change it in the desktop app.'
              : null,
        ),
    ];
  }

  static const _attachSources = [
    (
      ChatAttachmentSource.camera,
      'attach-camera',
      CanopyGlyph.camera1,
      'Take photo',
    ),
    (
      ChatAttachmentSource.photoLibrary,
      'attach-library',
      CanopyGlyph.images1,
      'Photo library',
    ),
    (
      ChatAttachmentSource.files,
      'attach-files',
      CanopyGlyph.pageAttachment,
      'Files',
    ),
  ];

  List<CanopyComposerSheetAction> _sheetActions(BuildContext context) {
    final attachments = this.attachments;
    final unavailableReason = attachmentsUnavailableReason;
    final plugins = this.plugins;
    final plan = _planMode;
    final pluginCount = plugins?.selectedCount();
    final canAdd =
        unavailableReason == null && (attachments?.canAdd() ?? false);
    final attachDisabledReason =
        unavailableReason ?? (canAdd ? null : kComposerAttachmentLimitReason);
    return [
      if (attachments != null || unavailableReason != null)
        for (final (source, id, glyph, label) in _attachSources)
          CanopyComposerSheetAction(
            id: id,
            glyph: glyph,
            label: label,
            enabled: canAdd,
            detail: source == _attachSources.first.$1
                ? attachDisabledReason
                : null,
            onSelected: () => attachments?.onAttach(source),
          ),
      if (plugins != null)
        CanopyComposerSheetAction(
          id: 'plugins',
          glyph: CanopyGlyph.puzzle,
          label: 'Plugins',
          count: pluginCount,
          onSelected: () =>
              unawaited(showComposerPluginsSheet(context, plugins)),
        ),
      if (plan != null)
        CanopyComposerSheetAction(
          id: 'plan',
          glyph: CanopyGlyph.map,
          label: 'Plan mode',
          toggled: plan.enabled,
          onSelected: plan.onToggle,
        ),
    ];
  }

  void _openActions(BuildContext context) {
    FocusManager.instance.primaryFocus?.unfocus();
    unawaited(
      showCanopyComposerActionSheet(context, actions: _sheetActions(context)),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final controls = this.controls;
    final voice = this.voice;
    final attachments = this.attachments;
    final hasActions =
        attachments != null ||
        attachmentsUnavailableReason != null ||
        plugins != null ||
        _planMode != null;
    final attached = attachedHeader != null;
    final header = attachedHeader ?? this.header;
    final composer = LayoutBuilder(
      builder: (context, constraints) => Padding(
        padding: EdgeInsets.fromLTRB(
          8,
          attached || constraints.maxHeight < 112 ? 0 : 8,
          8,
          constraints.maxHeight < 112 ? 0 : 8,
        ),
        child: Container(
          key: const ValueKey('chat-composer'),
          padding: const EdgeInsets.all(_inset),
          decoration: BoxDecoration(
            color: colors.surfaceRaised,
            border: Border.all(
              color: Theme.of(context).brightness == Brightness.dark
                  ? colors.border
                  : colors.border.withValues(alpha: 0),
              width: _borderWidth,
            ),
            borderRadius: BorderRadius.circular(_cornerRadius),
            boxShadow: CanopyCard.shadow(context, raised: true),
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              ?voiceModeRow,
              if (voiceModeRow == null)
                Flexible(
                  child: SingleChildScrollView(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        ListenableBuilder(
                          listenable: attachments?.listenable ?? controller,
                          builder: (context, _) {
                            final plan = _planMode;
                            final hasAttachments =
                                attachments?.hasAttachments() ?? false;
                            if (!(plan?.enabled ?? false) && !hasAttachments) {
                              return const SizedBox.shrink();
                            }
                            return Row(
                              key: const ValueKey('composer-context-row'),
                              spacing: 6,
                              children: [
                                if (plan != null && plan.enabled)
                                  ComposerPlanChip(
                                    key: const ValueKey('composer-plan'),
                                    onDisable: plan.onToggle,
                                  ),
                                if (hasAttachments && attachments != null)
                                  Expanded(child: attachments.strip),
                              ],
                            );
                          },
                        ),
                        ListenableBuilder(
                          listenable: Listenable.merge([
                            ?attachments?.listenable,
                            ?voice,
                          ]),
                          builder: (context, _) {
                            final dictating = switch (voice?.state) {
                              VoiceDictationState.listening ||
                              VoiceDictationState.connecting => true,
                              _ => false,
                            };
                            final suggestion =
                                (attachments?.hasAttachments() ?? false) ||
                                    dictating
                                ? null
                                : promptSuggestion;
                            return TextField(
                              key: const ValueKey('composer-draft'),
                              controller: controller,
                              autofocus: autofocus,
                              inputFormatters: [
                                if (suggestion != null)
                                  PromptSuggestionFormatter(suggestion),
                              ],
                              style: AppTypography.bodyLarge.copyWith(
                                color: colors.foreground,
                              ),
                              minLines: 1,
                              maxLines: 7,
                              textInputAction: TextInputAction.newline,
                              decoration: InputDecoration(
                                hintStyle: AppTypography.bodyLarge.copyWith(
                                  color: colors.foregroundMuted,
                                ),
                                hint: suggestion == null
                                    ? null
                                    : PromptSuggestionHint(
                                        suggestion: suggestion,
                                      ),
                                maintainHintSize: suggestion == null,
                                hintText: suggestion != null
                                    ? null
                                    : hintText ??
                                          (enabled
                                              ? 'Message the agent…'
                                              : 'Loading chat…'),
                                border: InputBorder.none,
                                enabledBorder: InputBorder.none,
                                focusedBorder: InputBorder.none,
                                filled: false,
                                contentPadding: const EdgeInsets.symmetric(
                                  horizontal: 4,
                                  vertical: 8,
                                ),
                              ),
                            );
                          },
                        ),
                      ],
                    ),
                  ),
                ),
              if (voiceModeRow == null)
                Row(
                  spacing: 4,
                  children: [
                    if (hasActions)
                      CanopyComposerActionsButton(
                        key: const ValueKey('composer-actions'),
                        tooltip: 'Add files and more',
                        onPressed: (actionsEnabled ?? enabled) && !sending
                            ? () => _openActions(context)
                            : null,
                      ),
                    Expanded(
                      child: switch ((controls, watchers)) {
                        (null, _) => const SizedBox(
                          height: CanopyComposerAction.touchTarget,
                        ),
                        (final controls?, null) => ComposerToolbar(
                          data: controls,
                        ),
                        (final controls?, final watchers?) => Row(
                          crossAxisAlignment: CrossAxisAlignment.end,
                          spacing: 4,
                          children: [
                            Flexible(child: ComposerToolbar(data: controls)),
                            watchers,
                          ],
                        ),
                      },
                    ),
                    _ComposerTrailing(
                      controller: controller,
                      sending: sending,
                      onSend: onSend,
                      enabled: enabled,
                      voiceEnabled: voiceEnabled ?? enabled,
                      voice: voice,
                      voiceModeButton: voiceModeButton,
                      attachments: attachments,
                      controls: controls,
                    ),
                  ],
                ),
            ],
          ),
        ),
      ),
    );
    final menu = ComposerLiveData<ComposerControlsData?>(
      value: controls,
      builder: (context, live) => ComposerCommandMenu(
        draft: controller,
        source: commands,
        actions: commands == null ? const [] : _actions(context, live),
        enabled: enabled,
        dollar: controls?.supportsDollarCommands ?? false,
        headerOverlap: attachedHeader != null ? _cornerRadius : 0,
        child: composer,
      ),
    );
    final minimumHeight =
        48 +
        8 +
        MediaQuery.textScalerOf(context).scale(40) +
        16 +
        48 +
        2 * (_inset + _borderWidth);
    return LayoutBuilder(
      builder: (context, constraints) => SingleChildScrollView(
        reverse: true,
        physics: const _DraftGroupScrollPhysics(),
        child: ConstrainedBox(
          constraints: BoxConstraints(
            maxHeight: constraints.maxHeight < minimumHeight
                ? minimumHeight
                : constraints.maxHeight,
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Padding(
                padding: attached
                    ? const EdgeInsets.fromLTRB(8, 8, 8, 0)
                    : const EdgeInsets.symmetric(horizontal: 8),
                child: _OverlapBelow(
                  overlap: attached ? _cornerRadius : 0,
                  child: ConstrainedBox(
                    constraints: BoxConstraints(
                      maxHeight:
                          (constraints.maxHeight - minimumHeight).clamp(
                            48.0,
                            double.infinity,
                          ) +
                          (attached ? _cornerRadius : 0),
                    ),
                    child: header ?? const SizedBox.shrink(),
                  ),
                ),
              ),
              Flexible(child: menu),
            ],
          ),
        ),
      ),
    );
  }
}

class PillChatInput extends StatelessWidget {
  const PillChatInput({
    super.key,
    required this.controller,
    required this.sending,
    required this.onSend,
    this.enabled = true,
    this.voiceEnabled,
    this.voice,
    this.voiceModeButton,
    this.hintText,
    this.leading,
  });

  static const double _inset = 3;
  static const double _borderWidth = 1;

  static const double _draftPadding = 12;

  final TextEditingController controller;
  final bool sending;
  final VoidCallback onSend;

  final bool enabled;

  final bool? voiceEnabled;

  final VoiceDictationController? voice;

  final Widget? voiceModeButton;
  final String? hintText;

  final Widget? leading;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final leading = this.leading;
    final lineHeight = MediaQuery.textScalerOf(
      context,
    ).scale(AppTypography.bodyLarge.fontSize!);
    final draftLine =
        lineHeight * AppTypography.bodyLarge.height! + 2 * _draftPadding;
    final oneLine =
        (draftLine > CanopyComposerAction.touchTarget
            ? draftLine
            : CanopyComposerAction.touchTarget) +
        2 * (_inset + _borderWidth);
    return Padding(
      padding: const EdgeInsets.all(8),
      child: Container(
        key: const ValueKey('chat-composer'),
        padding: const EdgeInsets.all(_inset),
        decoration: ShapeDecoration(
          color: colors.surfaceRaised,
          shape: _DraftPillBorder(
            side: BorderSide(color: colors.border, width: _borderWidth),
            oneLineHeight: oneLine,
          ),
        ),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.end,
          spacing: 4,
          children: [
            ?leading,
            Expanded(
              child: TextField(
                key: const ValueKey('composer-draft'),
                controller: controller,
                style: AppTypography.bodyLarge.copyWith(
                  color: colors.foreground,
                ),
                minLines: 1,
                maxLines: 6,
                textInputAction: TextInputAction.newline,
                decoration: InputDecoration(
                  hintStyle: AppTypography.bodyLarge.copyWith(
                    color: colors.foregroundMuted,
                  ),
                  hintText: hintText,
                  hintMaxLines: 1,
                  border: InputBorder.none,
                  enabledBorder: InputBorder.none,
                  focusedBorder: InputBorder.none,
                  filled: false,
                  isDense: true,
                  contentPadding: EdgeInsetsDirectional.fromSTEB(
                    leading == null ? 16 : 0,
                    _draftPadding,
                    0,
                    _draftPadding,
                  ),
                ),
              ),
            ),
            _ComposerTrailing(
              controller: controller,
              sending: sending,
              onSend: onSend,
              enabled: enabled,
              voiceEnabled: voiceEnabled ?? enabled,
              voice: voice,
              voiceModeButton: voiceModeButton,
            ),
          ],
        ),
      ),
    );
  }
}

class _ComposerTrailing extends StatelessWidget {
  const _ComposerTrailing({
    required this.controller,
    required this.sending,
    required this.onSend,
    required this.enabled,
    required this.voiceEnabled,
    required this.voice,
    required this.voiceModeButton,
    this.attachments,
    this.controls,
  });

  final TextEditingController controller;
  final bool sending;
  final VoidCallback onSend;
  final bool enabled;
  final bool voiceEnabled;
  final VoiceDictationController? voice;
  final Widget? voiceModeButton;
  final ChatInputAttachments? attachments;
  final ComposerControlsData? controls;

  @override
  Widget build(BuildContext context) {
    final voice = this.voice;
    final attachments = this.attachments;
    final controls = this.controls;
    return ListenableBuilder(
      listenable: Listenable.merge([
        controller,
        attachments?.listenable,
        voice,
      ]),
      builder: (context, _) {
        final hasDraft = controller.text.trim().isNotEmpty;
        final hasSendableAttachments =
            attachments?.hasSendableAttachments?.call() ??
            attachments?.hasAttachments() ??
            false;
        final hasComposerContent = hasDraft || hasSendableAttachments;
        final running = controls?.isRunning ?? false;
        final showStop = running && !hasComposerContent;
        final actionOnly = showStop || sending;
        final voiceMode = voiceModeButton;
        final voicePrimary =
            voiceMode != null && !hasComposerContent && !running && !sending;
        final attachmentsBlockSend =
            attachments != null && !attachments.canSend();
        final dictationActive = switch (voice?.state) {
          VoiceDictationState.listening ||
          VoiceDictationState.connecting => true,
          _ => false,
        };
        final Widget action = switch (voiceMode) {
          _ when showStop => CanopyComposerAction(
            key: const ValueKey('composer-stop'),
            stopping: true,
            onPressed: enabled ? controls?.onStop : null,
          ),
          final voiceMode? when voicePrimary => CanopyComposerPrimarySlot(
            primary: true,
            child: voiceMode,
          ),
          _ => CanopyComposerAction(
            key: const ValueKey('composer-send'),
            busy: sending,
            onPressed:
                enabled &&
                    !sending &&
                    hasComposerContent &&
                    !attachmentsBlockSend
                ? onSend
                : null,
          ),
        };
        return Row(
          mainAxisSize: MainAxisSize.min,
          spacing: 4,
          children: [
            if (voice != null && (!actionOnly || dictationActive))
              VoiceDictationButton(
                key: const ValueKey('composer-mic'),
                state: voice.state,
                onPressed: switch (voice.state) {
                  VoiceDictationState.listening => () => unawaited(
                    voice.stop(),
                  ),
                  _ when !voiceEnabled || sending => null,
                  VoiceDictationState.connecting => null,
                  VoiceDictationState.idle ||
                  VoiceDictationState.error => () => unawaited(voice.start()),
                },
              ),
            action,
          ],
        );
      },
    );
  }
}

class _DraftPillBorder extends OutlinedBorder {
  const _DraftPillBorder({super.side, required this.oneLineHeight});

  final double oneLineHeight;

  static const double _grownRadius = 20;

  RoundedRectangleBorder _shape(Rect rect) => RoundedRectangleBorder(
    side: side,
    borderRadius: BorderRadius.circular(
      rect.height <= oneLineHeight + 0.5 ? rect.height / 2 : _grownRadius,
    ),
  );

  @override
  EdgeInsetsGeometry get dimensions => EdgeInsets.all(side.strokeInset);

  @override
  Path getInnerPath(Rect rect, {TextDirection? textDirection}) =>
      _shape(rect).getInnerPath(rect, textDirection: textDirection);

  @override
  Path getOuterPath(Rect rect, {TextDirection? textDirection}) =>
      _shape(rect).getOuterPath(rect, textDirection: textDirection);

  @override
  void paint(Canvas canvas, Rect rect, {TextDirection? textDirection}) =>
      _shape(rect).paint(canvas, rect, textDirection: textDirection);

  @override
  _DraftPillBorder scale(double t) =>
      _DraftPillBorder(side: side.scale(t), oneLineHeight: oneLineHeight * t);

  @override
  _DraftPillBorder copyWith({BorderSide? side}) =>
      _DraftPillBorder(side: side ?? this.side, oneLineHeight: oneLineHeight);

  @override
  bool operator ==(Object other) =>
      other is _DraftPillBorder &&
      other.side == side &&
      other.oneLineHeight == oneLineHeight;

  @override
  int get hashCode => Object.hash(side, oneLineHeight);
}

class _OverlapBelow extends SingleChildRenderObjectWidget {
  const _OverlapBelow({required this.overlap, super.child});

  final double overlap;

  @override
  _RenderOverlapBelow createRenderObject(BuildContext context) =>
      _RenderOverlapBelow(overlap);

  @override
  void updateRenderObject(
    BuildContext context,
    _RenderOverlapBelow renderObject,
  ) => renderObject.overlap = overlap;
}

class _RenderOverlapBelow extends RenderProxyBox {
  _RenderOverlapBelow(this._overlap);

  double _overlap;
  set overlap(double value) {
    if (value == _overlap) return;
    _overlap = value;
    markNeedsLayout();
  }

  @override
  void performLayout() {
    final child = this.child;
    if (child == null) {
      size = constraints.smallest;
      return;
    }
    child.layout(constraints, parentUsesSize: true);
    final height = child.size.height;
    size = constraints.constrain(
      Size(child.size.width, height > _overlap ? height - _overlap : 0),
    );
  }

  @override
  Size computeDryLayout(BoxConstraints constraints) {
    final size = child?.getDryLayout(constraints) ?? constraints.smallest;
    return constraints.constrain(
      Size(size.width, size.height > _overlap ? size.height - _overlap : 0),
    );
  }

  @override
  double computeMinIntrinsicHeight(double width) {
    final height = super.computeMinIntrinsicHeight(width);
    return height > _overlap ? height - _overlap : 0;
  }

  @override
  double computeMaxIntrinsicHeight(double width) {
    final height = super.computeMaxIntrinsicHeight(width);
    return height > _overlap ? height - _overlap : 0;
  }

  @override
  void paint(PaintingContext context, Offset offset) {
    if (size.height > 0) super.paint(context, offset);
  }
}

class _DraftGroupScrollPhysics extends ClampingScrollPhysics {
  const _DraftGroupScrollPhysics({super.parent});

  @override
  bool get allowImplicitScrolling => false;

  @override
  _DraftGroupScrollPhysics applyTo(ScrollPhysics? ancestor) =>
      _DraftGroupScrollPhysics(parent: buildParent(ancestor));
}
