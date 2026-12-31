import 'package:provider/provider.dart';
import 'package:provider/single_child_widget.dart';
import 'package:mobile/config/app_config.dart';
import 'package:mobile/data/repositories/space_notifications_repository.dart';
import 'package:mobile/data/services/api_client.dart';
import 'package:mobile/data/services/space_notifications_api_service.dart';
import 'package:mobile/ui/features/device_link/space_notifications/space_notifications_view_model.dart';

SingleChildWidget spaceNotificationsProvider({
  required String? Function() sessionToken,
  required String? Function() twoFactorProof,
}) => ChangeNotifierProvider<SpaceNotificationsViewModel>(
  create: (_) => SpaceNotificationsViewModel(
    repository: AppConfig.hasAuthApiConfig
        ? HttpSpaceNotificationsRepository(
            service: SpaceNotificationsApiService(
              apiClient: ApiClient.withBaseUrlProvider(
                baseUrlProvider: () => AppConfig.apiBaseUrl,
                tokenProvider: sessionToken,
                twoFactorProofProvider: twoFactorProof,
              ),
            ),
          )
        : MockSpaceNotificationsRepository(),
  ),
);
