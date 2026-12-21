import 'package:flutter/material.dart';
import 'package:mobile/device_link/worktree_ref.dart';
import 'package:mobile/ui/core/file_viewer/file_viewer_source.dart';
import '../chats_view_model.dart';
import 'file_screen.dart';

/// Opens the files an agent links in a computer chat's transcript, like web
/// Remote Control: the computer resolves the link to one file in the
/// worktree, and the phone's viewer shows it. One link opens at a time.
class DeviceTranscriptFileOpener {
  DeviceTranscriptFileOpener(this.model);

  final DeviceChatsViewModel model;
  bool _opening = false;

  Future<void> open(
    BuildContext context,
    DeviceWorktreeRef ref,
    String href,
  ) async {
    if (_opening) return;
    final messenger = ScaffoldMessenger.of(context);
    final navigator = Navigator.of(context);
    void tell(String message) => messenger
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(message)));
    if (!model.online) {
      tell('Reconnect to your computer to open this file.');
      return;
    }
    _opening = true;
    try {
      final location = await model.files.openLink(ref, href);
      if (!context.mounted) {
        location?.close();
        return;
      }
      if (location == null) {
        tell('File not found in this worktree.');
        return;
      }
      await navigator.push<void>(
        MaterialPageRoute(
          builder: (_) => DeviceFileScreen(model: model, location: location),
        ),
      );
    } on FileViewerException catch (error) {
      tell(
        error.problem == FileViewerProblem.outdatedHost
            ? 'Update the app on your computer to open this file.'
            : "Couldn't open this file. Try again.",
      );
    } catch (_) {
      tell("Couldn't open this file. Try again.");
    } finally {
      _opening = false;
    }
  }
}
