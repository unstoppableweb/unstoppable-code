import 'package:flutter/material.dart';
import 'package:mobile/ui/core/external_links.dart';

final class ArtifactTapGate {
  ArtifactTapGate({this.now = DateTime.now});

  static const window = Duration(seconds: 1);
  static const _slop = 18.0;

  final DateTime Function() now;
  final _down = <int, Offset>{};
  DateTime? _tappedAt;

  void down(int pointer, Offset position) => _down[pointer] = position;

  bool up(int pointer, Offset position) {
    final start = _down.remove(pointer);
    if (start == null || (position - start).distance > _slop) return false;
    _tappedAt = now();
    return true;
  }

  void cancel(int pointer) => _down.remove(pointer);

  bool take() {
    final at = _tappedAt;
    _tappedAt = null;
    return at != null && now().difference(at) <= window;
  }
}

final _asciiHost = RegExp(r'^[0-9a-z._:-]+$');

String artifactLinkHost(Uri uri) =>
    uri.host.toLowerCase().replaceFirst(RegExp(r'\.+$'), '');

Uri? artifactExternalLink(String url, {required String appOrigin}) {
  final link = Uri.tryParse(url);
  final app = Uri.tryParse(appOrigin);
  if (link == null || app == null || link.host.isEmpty) return null;
  if (!link.isScheme('https') && !link.isScheme('http')) return null;
  if (link.userInfo.isNotEmpty) return null;
  final host = artifactLinkHost(link);
  return _asciiHost.hasMatch(host) && host != artifactLinkHost(app)
      ? link
      : null;
}

typedef OpenArtifactLink = Future<void> Function(String url);

const OpenArtifactLink openArtifactLink = openExternalUrl;

Future<void> followArtifactLink(
  BuildContext context,
  String url, {
  required bool confirm,
  required String appOrigin,
  required OpenArtifactLink open,
}) async {
  final link = artifactExternalLink(url, appOrigin: appOrigin);
  if (link == null) {
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        const SnackBar(content: Text("This link can't be opened here.")),
      );
    return;
  }
  if (confirm && !await _confirmed(context, link)) return;
  if (context.mounted) await open('$link');
}

Future<bool> _confirmed(BuildContext context, Uri link) async =>
    await showDialog<bool>(
      context: context,
      useRootNavigator: false,
      builder: (context) => AlertDialog(
        scrollable: true,
        title: const Text('Open this link?'),
        content: Text('$link'),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(context).pop(true),
            child: const Text('Open link'),
          ),
        ],
      ),
    ) ??
    false;
