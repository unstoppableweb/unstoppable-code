import 'package:mobile/config/app_config.dart';
import 'package:url_launcher/url_launcher.dart';

Future<void> openExternalUrl(String url) async {
  final uri = Uri.tryParse(url.trim());
  if (uri == null) return;
  try {
    await launchUrl(uri, mode: LaunchMode.externalApplication);
  } catch (_) {}
}

String orgBillingUrl(String orgId) {
  final base = AppConfig.apiBaseUrl;
  return '$base/organization/${Uri.encodeComponent(orgId)}/settings?tab=billing';
}

String accountBillingUrl() => '${AppConfig.apiBaseUrl}/account/billing';

String desktopDownloadUrl() => '${AppConfig.apiBaseUrl}/download';

const sourceRepositoryUrl =
    'https://github.com/unstoppableweb/unstoppable-code/tree/main';
