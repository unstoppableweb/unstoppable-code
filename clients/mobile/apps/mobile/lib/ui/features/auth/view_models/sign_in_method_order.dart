import 'package:mobile/data/models/social_provider.dart';

typedef SignInMethod = ({SocialProvider? provider});

List<SignInMethod> arrangeSignInMethods({
  required List<SocialProvider> providers,
  required bool emailAvailable,
  required bool isIOS,
}) {
  final lead = isIOS ? SocialProvider.apple : SocialProvider.google;
  return [
    if (providers.contains(lead)) (provider: lead),
    for (final provider in providers)
      if (provider != lead) (provider: provider),
    if (emailAvailable) (provider: null),
  ];
}
