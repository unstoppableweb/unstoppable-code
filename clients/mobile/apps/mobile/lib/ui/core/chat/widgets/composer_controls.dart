import 'package:mobile/data/models/selection_metadata.dart';
import 'package:mobile/data/models/agent_model_selection.dart';
import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/scheduler.dart';
import 'package:mobile/core/design-system/composer/canopy_composer_control.dart';
import 'package:mobile/core/design-system/composer/canopy_effort_control.dart';
import 'package:mobile/core/design-system/composer/canopy_model_icon.dart';
import 'package:mobile/data/models/chat_message.dart';
import 'package:mobile/data/models/model_picker_tab_store.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/skeleton/canopy_text_skeleton.dart';
import 'package:mobile/ui/core/typography.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/chat/view_models/model_picker_catalog.dart';
import 'package:mobile/ui/core/chat/widgets/model_picker_sheet.dart';
import 'package:provider/provider.dart';

class PlanModeControl {
  const PlanModeControl({required this.enabled, required this.onToggle});

  final bool enabled;
  final VoidCallback onToggle;
}

class EffortControl {
  const EffortControl({
    required this.level,
    required this.levels,
    required this.onSelect,
    this.chatId,
  });

  final String level;

  final List<String> levels;

  final Future<bool> Function(String level) onSelect;

  final String? chatId;
}

class ModelAutoControl {
  const ModelAutoControl({required this.selected, required this.onSelect});

  final bool selected;
  final VoidCallback onSelect;
}

enum ModelCatalogStatus { absent, loading, failed, loaded }

class ComposerControlsData {
  const ComposerControlsData({
    required this.providerType,
    required this.modelLabel,
    required this.selectedModelId,
    required this.availableModels,
    required this.providerAvailability,
    this.planMode,
    required this.effort,
    required this.speed,
    required this.supportsFastMode,
    required this.isRunning,
    required this.onSelectModel,
    required this.onToggleFast,
    required this.onStop,
    required this.catalogStatus,
    this.onRetryCatalog,
    this.emptyCatalogHint,
    this.executionHarness,
    this.lockedHarness,
    this.auto,
  });

  final String? providerType;
  final String? modelLabel;

  final String? selectedModelId;
  final List<ModelOption> availableModels;
  final ProviderAvailability? providerAvailability;
  final PlanModeControl? planMode;
  final EffortControl? effort;

  final CanopyEffortSpeed speed;

  final bool supportsFastMode;
  final bool isRunning;

  final void Function(String model, {String? executionHarness})? onSelectModel;

  final VoidCallback onToggleFast;
  final VoidCallback onStop;
  final ModelCatalogStatus catalogStatus;

  final VoidCallback? onRetryCatalog;

  final String? emptyCatalogHint;

  final String? executionHarness;

  final String? lockedHarness;

  final ModelAutoControl? auto;

  String? get pickerSelectionId => modelPickerSelectionId(selectedModelId);

  ModelOption? get pickerSelection =>
      availableModels.where((row) => row.id == pickerSelectionId).firstOrNull;

  List<ModelOption> get pickerModels => availableModels.map((row) {
    final next = resolveModelSelectionMetadata(
      catalog: availableModels,
      selection: row.id,
    );
    final harness = modelCandidateHarness(
      next.modelRow ?? row,
      _selectionHarness(row.id),
    );
    final support =
        next.agentRow?.agentSelection?.supportedModels[next.concreteModelId];
    return row.forExecution(
      selection: row.id,
      executionHarness: support == null || support.contains(harness)
          ? harness
          : null,
    );
  }).toList();

  String? _selectionHarness(String? selection) {
    if (lockedHarness != null) return lockedHarness;
    final next = resolveModelSelectionMetadata(
      catalog: availableModels,
      selection: selection,
    );
    if (next.concreteModelId == null ||
        next.concreteModelId !=
            effectiveAgentModel(availableModels, selectedModelId)) {
      return null;
    }
    final support =
        next.agentRow?.agentSelection?.supportedModels[next.concreteModelId];
    if (support != null && !support.contains(executionHarness)) return null;
    final row = next.modelRow;
    return row == null ? null : modelCandidateHarness(row, executionHarness);
  }

  void selectModel(String selection) {
    final choice = selectionModelOption(
      availableModels,
      selection,
      executionHarness: _selectionHarness(selection),
    );
    onSelectModel?.call(selection, executionHarness: choice?.harness);
  }

  bool get autoSelected => auto?.selected ?? false;

  bool get canToggleFast =>
      supportsFastMode && speed != CanopyEffortSpeed.ultraFast;

  ModelOption? get selectedModel => resolveModelSelectionMetadata(
    catalog: availableModels,
    selection: selectedModelId,
    executionHarness: executionHarness ?? lockedHarness,
  ).metadataRow;

  bool get supportsDollarCommands =>
      (executionHarness ??
          lockedHarness ??
          selectedModel?.harness ??
          providerType) ==
      'codex';

  String? get modelControlLabel {
    if (autoSelected) return 'Auto';
    if (selectionRetired) return 'Model no longer available';
    if (pickerSelection?.label case final label?) return label;
    if (selectedAgentId(selectedModelId) == null) {
      if (modelLabel case final label? when label != selectedModelId) {
        return label;
      }
    }
    return catalogStatus == ModelCatalogStatus.loading ? null : 'Model';
  }

  bool get selectionRetired =>
      !autoSelected &&
      catalogStatus == ModelCatalogStatus.loaded &&
      pickerSelectionId != null &&
      pickerSelection == null;
}

Future<void> showComposerModelPicker(
  BuildContext context,
  ValueListenable<ComposerControlsData> data,
) async {
  final store = Provider.of<ModelPickerTabStore?>(context, listen: false);
  final stored = ModelPickerTab.fromName(await store?.read());
  if (!context.mounted) return;
  await showModalBottomSheet<void>(
    context: context,
    showDragHandle: true,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (_) => ModelPickerSheet(
      data: data,
      initialTab: stored,
      onTabChanged: (tab) => unawaited(store?.write(tab.name)),
    ),
  );
}

Future<void> showComposerEffortSheet(
  BuildContext context,
  ValueListenable<ComposerControlsData?> data,
) => showModalBottomSheet<void>(
  context: context,
  showDragHandle: true,
  isScrollControlled: true,
  useSafeArea: true,
  builder: (_) => ValueListenableBuilder<ComposerControlsData?>(
    valueListenable: data,
    builder: (context, data, _) {
      final effort = data?.effort;
      if (data == null || effort == null) {
        SchedulerBinding.instance.addPostFrameCallback((_) {
          final route = context.mounted ? ModalRoute.of(context) : null;
          if (route != null && route.isCurrent) Navigator.of(context).pop();
        });
        return const SizedBox.shrink();
      }
      return SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(16, 0, 8, 16),
          child: KeyedSubtree(
            key: ValueKey((effort.chatId, data.selectedModelId)),
            child: CanopyEffortPanel(
              key: const ValueKey('composer-effort-sheet'),
              level: effort.level,
              levels: effort.levels,
              onSelect: effort.onSelect,
              speed: data.supportsFastMode ? data.speed : null,
              onToggleFast: data.canToggleFast ? data.onToggleFast : null,
            ),
          ),
        ),
      );
    },
  ),
);

class ComposerLiveData<T> extends StatefulWidget {
  const ComposerLiveData({
    super.key,
    required this.value,
    required this.builder,
  });

  final T value;
  final Widget Function(BuildContext context, ValueListenable<T> live) builder;

  @override
  State<ComposerLiveData<T>> createState() => _ComposerLiveDataState<T>();
}

class _ComposerLiveDataState<T> extends State<ComposerLiveData<T>> {
  late final ValueNotifier<T> _live = ValueNotifier(widget.value);

  @override
  void didUpdateWidget(ComposerLiveData<T> oldWidget) {
    super.didUpdateWidget(oldWidget);
    SchedulerBinding.instance.addPostFrameCallback((_) {
      if (mounted) _live.value = widget.value;
    });
  }

  @override
  void dispose() {
    _live.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => widget.builder(context, _live);
}

class ComposerToolbar extends StatelessWidget {
  const ComposerToolbar({super.key, required this.data});

  final ComposerControlsData data;

  static const double _modelMinWidth = 48;

  static const double _chipPadding = 24;
  static const double _glyphAndGap = 22;

  static const double _modelMaxWidth = 160;

  @override
  Widget build(BuildContext context) => ComposerLiveData<ComposerControlsData>(
    value: data,
    builder: (context, live) => LayoutBuilder(
      builder: (context, constraints) => _toolbar(context, live, constraints),
    ),
  );

  Widget _toolbar(
    BuildContext context,
    ValueListenable<ComposerControlsData> live,
    BoxConstraints constraints,
  ) {
    final colors = AppColors.of(context);
    final selected = data.pickerSelection;
    final label = data.modelControlLabel;
    final effort = data.effort;
    final speed = data.supportsFastMode
        ? data.speed
        : CanopyEffortSpeed.regular;
    final scaler = MediaQuery.textScalerOf(context);
    final modelWidth = label == null
        ? _modelMinWidth
        : (_chipPadding + _glyphAndGap + _textWidth(label, scaler)).clamp(
            _modelMinWidth,
            _modelMaxWidth,
          );
    final effortLabelWidth = effort == null
        ? 0.0
        : _chipPadding +
              (speed == CanopyEffortSpeed.regular ? 0 : 18) +
              _textWidth(canopyEffortLabel(effort.level), scaler);
    final effortShowsLabel =
        constraints.maxWidth >=
        modelWidth +
            4 +
            (effortLabelWidth < CanopyEffortTrigger.touchTarget
                ? CanopyEffortTrigger.touchTarget
                : effortLabelWidth);
    final effortMaxWidth = constraints.maxWidth - _modelMinWidth;
    return ConstrainedBox(
      constraints: const BoxConstraints(
        minHeight: CanopyEffortTrigger.touchTarget,
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        spacing: 4,
        children: [
          Flexible(
            fit: FlexFit.loose,
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: _modelMaxWidth),
              child: label == null
                  ? const _ModelLabelPlaceholder()
                  : CanopyComposerControl(
                      key: const ValueKey('composer-model'),
                      glyph: CanopyGlyph.agent,
                      leading: data.autoSelected
                          ? CanopyIcon(
                              glyph: CanopyGlyph.sparkle,
                              size: 16,
                              tint: colors.foregroundSecondary,
                            )
                          : CanopyModelIcon(
                              vendor: selected == null
                                  ? data.providerType ?? 'other'
                                  : _modelVendor(selected),
                              tint: colors.foregroundSecondary,
                            ),
                      label: label,
                      onTap: data.onSelectModel == null
                          ? null
                          : () => unawaited(
                              showComposerModelPicker(context, live),
                            ),
                    ),
            ),
          ),
          if (effort != null && label != null)
            ConstrainedBox(
              constraints: BoxConstraints(maxWidth: effortMaxWidth),
              child: CanopyEffortTrigger(
                key: const ValueKey('composer-thinking'),
                level: effort.level,
                speed: speed,
                showLabel: effortShowsLabel,
                onTap: () => unawaited(showComposerEffortSheet(context, live)),
              ),
            ),
        ],
      ),
    );
  }
}

class _ModelLabelPlaceholder extends StatelessWidget {
  const _ModelLabelPlaceholder();

  @override
  Widget build(BuildContext context) => Semantics(
    key: const ValueKey('composer-model-loading'),
    label: 'Loading model',
    child: SizedBox(
      height: CanopyComposerControl.height,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          spacing: 6,
          children: [
            CanopyIcon(
              glyph: CanopyGlyph.agent,
              size: 16,
              tint: AppColors.of(context).disabledTint,
            ),
            Flexible(
              child: CanopyTextSkeleton(
                sample: 'Model name',
                style: AppTypography.bodySmall,
              ),
            ),
          ],
        ),
      ),
    ),
  );
}

double _textWidth(String text, TextScaler scaler) {
  final painter = TextPainter(
    text: TextSpan(text: text, style: AppTypography.bodySmall),
    textScaler: scaler,
    maxLines: 1,
    textDirection: TextDirection.ltr,
  )..layout();
  final width = painter.width;
  painter.dispose();
  return width;
}

String _modelVendor(ModelOption model) {
  final vendor = model.vendor?.trim();
  return vendor != null && vendor.isNotEmpty
      ? vendor
      : model.provider == 'ollama'
      ? 'ollama'
      : 'other';
}
