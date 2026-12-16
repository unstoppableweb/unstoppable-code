import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/card/canopy_card.dart';
import 'package:mobile/core/design-system/entrance/canopy_entrance.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/core/design-system/search-field/canopy_search_field.dart';
import 'package:mobile/data/models/computer_activity/pipeline_dispatch.dart';
import 'package:mobile/ui/core/design_tokens.dart';
import 'package:mobile/ui/core/typography.dart';

const int _searchThreshold = 8;

class PipelinePickerBody extends StatefulWidget {
  const PipelinePickerBody({
    super.key,
    required this.padding,
    required this.pipelines,
    required this.refreshing,
    required this.onRefresh,
    required this.onOpen,
  });
  final EdgeInsets padding;
  final List<RemotePipelineDescriptor> pipelines;
  final bool refreshing;
  final Future<void> Function() onRefresh;
  final ValueChanged<RemotePipelineDescriptor> onOpen;
  @override
  State<PipelinePickerBody> createState() => _PipelinePickerBodyState();
}

class _PipelinePickerBodyState extends State<PipelinePickerBody> {
  final _search = TextEditingController();
  String _query = '';
  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  bool _matches(RemotePipelineDescriptor pipeline) {
    final query = _query.trim().toLowerCase();
    return query.isEmpty ||
        pipeline.name.toLowerCase().contains(query) ||
        (pipeline.description?.toLowerCase().contains(query) ?? false);
  }

  @override
  Widget build(BuildContext context) => _buildContent(
    widget.padding,
    widget.pipelines,
    widget.pipelines.where(_matches).toList(),
  );
  Widget _buildContent(
    EdgeInsets padding,
    List<RemotePipelineDescriptor> all,
    List<RemotePipelineDescriptor> pipelines,
  ) {
    final theme = Theme.of(context);
    if (all.isEmpty && widget.refreshing) {
      return Padding(
        padding: padding,
        child: const Center(child: CircularProgressIndicator()),
      );
    }
    if (all.isEmpty) {
      return Padding(
        padding: padding.add(const EdgeInsets.symmetric(horizontal: 24)),
        child: Center(
          child: Text(
            'No pipelines can be run in this worktree.',
            key: const ValueKey('pipeline-picker-empty'),
            textAlign: TextAlign.center,
            style: theme.textTheme.bodyMedium,
          ),
        ),
      );
    }
    return RefreshIndicator(
      onRefresh: widget.onRefresh,
      edgeOffset: padding.top,
      child: ListView(
        padding: padding.add(const EdgeInsets.symmetric(vertical: 8)),
        children: [
          if (all.length >= _searchThreshold)
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
              child: CanopySearchField(
                key: const ValueKey('pipeline-picker-search'),
                controller: _search,
                hintText: 'Search pipelines',
                onChanged: (value) => setState(() => _query = value),
              ),
            ),
          for (final (index, pipeline) in pipelines.indexed)
            CanopyEntrance(
              index: index,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
                child: _PipelineRow(
                  key: ValueKey(
                    'pipeline-picker-row:${pipeline.origin.name}:${pipeline.pipelineId}',
                  ),
                  pipeline: pipeline,
                  onTap: () => widget.onOpen(pipeline),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// One startable pipeline as a raised, pressable card: its name over its
/// description, with where it comes from in a pill.
class _PipelineRow extends StatelessWidget {
  const _PipelineRow({super.key, required this.pipeline, required this.onTap});

  final RemotePipelineDescriptor pipeline;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final description = pipeline.description;
    return CanopyCard(
      radius: AppRadii.xl,
      onTap: onTap,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 64),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          child: Row(
            children: [
              DecoratedBox(
                decoration: BoxDecoration(
                  color: colors['bg-muted'],
                  borderRadius: BorderRadius.circular(AppRadii.md + 2),
                ),
                child: SizedBox.square(
                  dimension: 36,
                  child: Center(
                    child: CanopyIcon(
                      glyph: CanopyGlyph.play,
                      size: 20,
                      tint: colors.foregroundSecondary,
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      pipeline.name,
                      style: AppTypography.title.copyWith(
                        color: colors.foreground,
                      ),
                    ),
                    if (description != null)
                      Text(
                        description,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: AppTypography.bodySmall.copyWith(
                          color: colors.foregroundSecondary,
                        ),
                      ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              _OriginBadge(origin: pipeline.origin),
            ],
          ),
        ),
      ),
    );
  }
}

class _OriginBadge extends StatelessWidget {
  const _OriginBadge({required this.origin});

  final RemotePipelineOrigin origin;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final label = switch (origin) {
      RemotePipelineOrigin.bundled => 'Bundled',
      RemotePipelineOrigin.user => 'Custom',
      RemotePipelineOrigin.project => 'Project',
      RemotePipelineOrigin.shared => 'Shared',
      RemotePipelineOrigin.curated => 'Curated',
    };
    return DecoratedBox(
      decoration: BoxDecoration(
        color: colors['bg-muted'],
        borderRadius: BorderRadius.circular(AppRadii.full),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
        child: Text(
          label,
          style: AppTypography.compactLabel.copyWith(
            color: colors.foregroundSecondary,
          ),
        ),
      ),
    );
  }
}
