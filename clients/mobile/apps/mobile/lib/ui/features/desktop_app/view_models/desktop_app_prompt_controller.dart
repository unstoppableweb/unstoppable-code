import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:mobile/brand/brand.g.dart';
import 'package:mobile/services/desktop_app/desktop_app_prompt_policy.dart';
import 'package:mobile/services/link_sharer.dart';
import 'package:mobile/ui/core/desktop_app_link.dart';
import 'package:mobile/ui/core/dispose_safe_notifier.dart';
import 'package:mobile/ui/features/desktop_app/view_models/desktop_app_prompt_presentation.dart';

/// Opens the desktop download/share sheet from the navigation drawer.
class DesktopAppPromptController extends ChangeNotifier
    with DisposeSafeNotifier {
  DesktopAppPromptController({
    required this._isActive,
    required this._downloadUrl,
    required this._sharer,
    Future<void> Function(String text)? copy,
    required this._showPrompt,
  }) : _copy = copy ?? _copyToClipboard;

  final bool Function() _isActive;
  final String Function() _downloadUrl;
  final LinkSharer _sharer;
  final Future<void> Function(String text) _copy;
  final DesktopAppPromptPresenter _showPrompt;

  String? _accountScope;
  DesktopPairing _pairing = DesktopPairing.unknown;

  bool _presenting = false;

  /// Whether the signed-in account has no paired desktop, so the drawer
  /// offers the desktop app.
  bool get canOffer =>
      _isActive() &&
      canOfferDesktopApp(accountScope: _accountScope, pairing: _pairing);

  /// Publishes the signed-in account (`null` while signed out) and what is
  /// known about its paired desktop.
  void updateContext({
    required String? accountScope,
    required DesktopPairing pairing,
  }) {
    if (accountScope == _accountScope && pairing == _pairing) return;
    _accountScope = accountScope;
    _pairing = pairing;
    notifyListenersSafe();
  }

  /// Opens the prompt on request, even after the account closed it before.
  Future<void> open(BuildContext context) async {
    if (_presenting || !canOffer) return;
    await _run(context);
  }

  Future<void> _run(BuildContext context) async {
    final scope = _accountScope;
    if (scope == null) return;
    _presenting = true;
    notifyListenersSafe();
    try {
      DesktopAppPromptChoice choice;
      try {
        choice = await _showPrompt(context);
      } catch (error) {
        debugPrint('Desktop app prompt failed to show: $error');
        choice = (action: DesktopAppPromptAction.dismissed, shareOrigin: null);
      }
      switch (choice.action) {
        case DesktopAppPromptAction.share:
          await shareLink(origin: choice.shareOrigin);
        case DesktopAppPromptAction.copy:
          final copied = await _copyUrl();
          if (!context.mounted) return;
          _showCopyResult(context, copied: copied);
        case DesktopAppPromptAction.notNow:
        case DesktopAppPromptAction.dismissed:
          break;
      }
    } finally {
      _presenting = false;
      notifyListenersSafe();
    }
  }

  Future<void> shareLink({Rect? origin}) async {
    final url = _downloadUrl();
    try {
      await _sharer.share(
        text: 'Get ${Brand.productDisplayName} for your computer: $url',
        subject: '${Brand.productDisplayName} for your computer',
        origin: origin,
      );
    } catch (error) {
      debugPrint('Desktop app link not shared: $error');
    }
  }

  Future<void> copyLink(BuildContext context) async {
    final copied = await _copyUrl();
    if (!context.mounted) return;
    _showCopyResult(context, copied: copied);
  }

  Future<bool> _copyUrl() async {
    try {
      await _copy(_downloadUrl());
      return true;
    } catch (error) {
      debugPrint('Desktop app link not copied: $error');
      return false;
    }
  }

  static void _showCopyResult(BuildContext context, {required bool copied}) =>
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        SnackBar(
          key: const ValueKey('desktop-app-prompt-copy-result'),
          content: Text(copied ? 'Link copied' : "Couldn't copy to clipboard"),
        ),
      );

  static Future<void> _copyToClipboard(String text) =>
      Clipboard.setData(ClipboardData(text: text));
}

/// The prompt's share and copy as a plain [DesktopAppLink]. Provider rejects a
/// `Listenable` as a plain provided value, so setup reads this adapter rather
/// than the controller itself.
final class DesktopAppPromptLink implements DesktopAppLink {
  const DesktopAppPromptLink(this._prompt);

  final DesktopAppPromptController _prompt;

  @override
  Future<void> shareLink({Rect? origin}) => _prompt.shareLink(origin: origin);

  @override
  Future<void> copyLink(BuildContext context) => _prompt.copyLink(context);
}
