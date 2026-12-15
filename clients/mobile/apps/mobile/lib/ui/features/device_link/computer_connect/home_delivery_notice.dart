import 'dart:async';

import 'package:flutter/material.dart';
import 'package:mobile/core/design-system/icon/canopy_glyph.dart';
import 'package:mobile/data/models/workspace_context.dart';
import 'package:mobile/ui/core/widgets/inline_notice.dart';
import 'package:provider/provider.dart';

import '../chats_screen.dart';
import 'controller.dart';
import 'home_launcher.dart';

/// Home's notice for a send whose delivery is unconfirmed, with Check
/// delivery opening the chat it went to. Whatever that send's destination
/// was, including one an earlier build offered, it stays checkable. Renders
/// nothing while no send is unconfirmed.
class HomeDeliveryNotice extends StatelessWidget {
  const HomeDeliveryNotice({
    super.key,
    required this.launcher,
    required this.controller,
    required this.workspaceContext,
  });

  final ComputerHomeLauncher launcher;
  final ComputerConnectController controller;
  final WorkspaceContext workspaceContext;

  Future<void> _resume(BuildContext context) async {
    final launcher = this.launcher;
    final ref = await launcher.resume(workspaceContext);
    if (ref == null) return;
    try {
      if (!context.mounted ||
          (context.read<WorkspaceContext?>() ??
                  const WorkspaceContext.personal()) !=
              workspaceContext) {
        return;
      }
      await Navigator.of(context).push<void>(
        MaterialPageRoute(
          builder: (_) => DeviceChatScreen(
            model: launcher.controller.chats,
            locationLabel: ref.title,
            worktree: launcher.controller.activityContext(ref),
          ),
        ),
      );
    } finally {
      await launcher.finish();
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: Listenable.merge([launcher, controller]),
    builder: (context, _) => launcher.pendingRef == null
        ? const SizedBox.shrink()
        : InlineNotice(
            key: const ValueKey('home-delivery-notice'),
            glyph: CanopyGlyph.circleInfo,
            state:
                'Delivery is unconfirmed. Check the existing chat before starting another.',
            actions: [
              if (!launcher.busy && !controller.scopePending)
                (
                  label: 'Check delivery',
                  glyph: CanopyGlyph.arrowRight,
                  onPressed: () => unawaited(_resume(context)),
                ),
            ],
          ),
  );
}
