import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/core/design-system/icon/canopy_icon.dart';
import 'package:mobile/ui/core/design_tokens.dart';

/// Opens the worktree's file browser from the top of the activity
/// sidebar's Files tab, above its changed files.
class BrowseFilesRow extends StatelessWidget {
  const BrowseFilesRow({super.key, required this.onTap});

  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    return Semantics(
      button: true,
      excludeSemantics: true,
      label: 'Browse all files',
      onTap: onTap,
      child: InkWell(
        key: const ValueKey('browse-all-files'),
        onTap: onTap,
        // DESIGN.md: touch targets at least 44 x 44.
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 44),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
            child: Row(
              children: [
                CanopyIcon(
                  glyph: CanopyGlyph.folder1,
                  size: 16,
                  tint: colors.foregroundSecondary,
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Text(
                    'Browse all files',
                    style: Theme.of(context).textTheme.bodySmall,
                  ),
                ),
                CanopyIcon(
                  glyph: CanopyGlyph.chevronRightSmall,
                  size: 16,
                  tint: colors.foregroundMuted,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
