'use client';

import {
  createContext,
  useContext,
  type AnchorHTMLAttributes,
  type ComponentType,
  type CSSProperties,
  type ImgHTMLAttributes,
  type JSX,
  type ReactNode,
  type Ref,
} from 'react';
import type {
  AccountOrganizationSettingsClient,
  SettingsNavigationPort,
  SettingsReplayPrivacy,
  SettingsSelectionStorage,
} from '@canopy/app-core/settings';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import type { AiGatewayKind } from '@canopy/protocol/model-gateway/presets';
import { NO_ISSUE_TRACKER_OFFERS } from '../../issue-trackers/issue-tracker-offers';
import type { IssueTrackerOffer } from '../../issue-trackers/IssueTrackerChoiceRow';

export interface SettingsLinkProps extends Omit<
  AnchorHTMLAttributes<HTMLAnchorElement>,
  'href'
> {
  readonly href: string;
  readonly prefetch?: boolean | null;
  readonly replace?: boolean;
  readonly scroll?: boolean;
  readonly ref?: Ref<HTMLAnchorElement>;
  readonly children?: ReactNode;
}

export type SettingsLinkComponent = ComponentType<SettingsLinkProps>;

export interface SettingsImageProps {
  readonly src: string;
  readonly alt: string;
  readonly width?: number;
  readonly height?: number;
  readonly fill?: boolean;
  readonly sizes?: string;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly unoptimized?: boolean;
  readonly priority?: boolean;
  readonly referrerPolicy?: ImgHTMLAttributes<HTMLImageElement>['referrerPolicy'];
  readonly onError?: () => void;
  readonly 'data-testid'?: string;
}

export type SettingsImageComponent = ComponentType<SettingsImageProps>;

export interface SettingsRouter {
  push(href: string, options?: { scroll?: boolean }): void;
  replace(href: string, options?: { scroll?: boolean }): void;
  refresh(): void;
  back(): void;
}

export interface SettingsSearchParams {
  get(name: string): string | null;
  getAll(name: string): string[];
  has(name: string): boolean;
  toString(): string;
  forEach(callback: (value: string, key: string) => void): void;
}

export interface SettingsBrand {
  readonly id: string;
  readonly displayName: string;
  readonly internalName: string;
}

export interface SettingsWorkspaceContext {
  readonly enabled: boolean;
  readonly accountKey: string | null;
  readonly workspaceContext: WorkspaceContext;
  readonly selectOrganization: (
    organizationId: string,
    onSettled?: (selected: boolean) => void,
  ) => void;
  readonly selectPersonal: () => void;
}

export interface SettingsLogger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface AiGatewayConnectionKeyProps {
  readonly label?: string;
  readonly onReadinessChange?: (ready: boolean) => void;
  readonly organizationId: string;
  readonly baseUrl: string;
  readonly gatewayKind?: AiGatewayKind | null;
  readonly gatewayId?: string;
  readonly revision: number;
}

export interface DeviceAiGatewayChoice {
  readonly deviceBaseUrl: string;
  readonly deviceDisplayName: string | null;
  readonly accountBaseUrl: string;
  readonly accountDisplayName: string | null;
  readonly accountRevision: string;
}

export type DeviceAiGatewayDecision = 'device' | 'account';

export interface DeviceAiGatewayChoicePort {
  read(): Promise<DeviceAiGatewayChoice | null>;
  choose(
    decision: DeviceAiGatewayDecision,
    accountRevision: string,
  ): Promise<void>;
}

export type AiGatewayDeviceKeyStatus =
  | 'loading'
  | 'saved'
  | 'rejected'
  | 'missing'
  | 'old-url'
  | 'not-used'
  | 'unavailable';

export interface AiGatewayDeviceKeyInput {
  readonly organizationId: string;
  readonly baseUrl: string;
  readonly gatewayId?: string;
  readonly revision: number;
}

export interface AiGatewayDeviceUse {
  readonly used: boolean | null;
  setUsed(used: boolean): Promise<void>;
}

export interface SettingsFileDownloadRequest {
  readonly path: string;
  readonly suggestedName: string;
}

export type SettingsFileDownloadResult =
  | { readonly ok: true; readonly saved: boolean }
  | {
      readonly ok: false;
      readonly reason:
        | 'invalid'
        | 'unauthenticated'
        | 'forbidden'
        | 'not_found'
        | 'gone'
        | 'too_large'
        | 'busy'
        | 'failed';
    };

export type SettingsFileDownload = (
  request: SettingsFileDownloadRequest,
) => Promise<SettingsFileDownloadResult>;

export interface SettingsUiHost {
  readonly client: AccountOrganizationSettingsClient;
  readonly Link: SettingsLinkComponent;
  readonly Image: SettingsImageComponent;
  readonly storage: SettingsSelectionStorage;
  readonly privacy: SettingsReplayPrivacy;
  webOrigin(): string;
  logger(scope: string): SettingsLogger;
  useRouter(): SettingsRouter;
  usePathname(): string;
  useSearchParams(): SettingsSearchParams;
  useNavigation(): SettingsNavigationPort;
  useBrand(): SettingsBrand;
  useScrollElement(): HTMLElement | null;
  useTopUpFeePercent(): number;
  useWorkspaceContext(): SettingsWorkspaceContext;
  readonly AiGatewayConnectionKey?: ComponentType<AiGatewayConnectionKeyProps>;
  readonly deviceAiGatewayChoice?: DeviceAiGatewayChoicePort;
  readonly useAiGatewayDeviceKey?: (
    input: AiGatewayDeviceKeyInput,
  ) => AiGatewayDeviceKeyStatus;
  readonly useAiGatewayDeviceUse?: (
    organizationId: string,
  ) => AiGatewayDeviceUse | null;
  readonly useDownloadFile?: () => SettingsFileDownload | null;
  readonly providerApiKeys?: boolean;
  readonly useMultipleAiGateways?: () => boolean;
  readonly useBotModesEnabled?: () => boolean;
  readonly useIssueTrackerOffers?: () => readonly IssueTrackerOffer[];
}

const SettingsHostContext = createContext<SettingsUiHost | null>(null);

export interface SettingsHostProviderProps {
  readonly host: SettingsUiHost;
  readonly children: ReactNode;
}

export function SettingsHostProvider({
  host,
  children,
}: SettingsHostProviderProps): JSX.Element {
  return (
    <SettingsHostContext.Provider value={host}>
      {children}
    </SettingsHostContext.Provider>
  );
}

export function useSettingsHost(): SettingsUiHost {
  const host = useContext(SettingsHostContext);
  if (host === null)
    throw new Error(
      'Shared settings UI must render inside a <SettingsHostProvider>.',
    );
  return host;
}

export function useOptionalSettingsHost(): SettingsUiHost | null {
  return useContext(SettingsHostContext);
}

export function useSettingsClient(): AccountOrganizationSettingsClient {
  return useSettingsHost().client;
}

export function useSettingsRouter(): SettingsRouter {
  return useSettingsHost().useRouter();
}

export function useSettingsPathname(): string {
  return useSettingsHost().usePathname();
}

export function useSettingsSearchParams(): SettingsSearchParams {
  return useSettingsHost().useSearchParams();
}

export function useSettingsNavigation(): SettingsNavigationPort {
  return useSettingsHost().useNavigation();
}

export function useSettingsBrand(): SettingsBrand {
  return useSettingsHost().useBrand();
}

export function useSettingsScrollElement(): HTMLElement | null {
  return useSettingsHost().useScrollElement();
}

export function useSettingsTopUpFeePercent(): number {
  return useSettingsHost().useTopUpFeePercent();
}

export function useSettingsWorkspaceContext(): SettingsWorkspaceContext {
  return useSettingsHost().useWorkspaceContext();
}

const NO_DOWNLOAD = (): null => null;

export function useSettingsProviderApiKeys(): boolean {
  return useSettingsHost().providerApiKeys === true;
}

export function useSettingsDownloadFile(): SettingsFileDownload | null {
  return (useSettingsHost().useDownloadFile ?? NO_DOWNLOAD)();
}

export function useSettingsAiGatewayConnectionKey():
  | ComponentType<AiGatewayConnectionKeyProps>
  | undefined {
  return useSettingsHost().AiGatewayConnectionKey;
}

export function useSettingsDeviceAiGatewayChoice():
  | DeviceAiGatewayChoicePort
  | undefined {
  return useSettingsHost().deviceAiGatewayChoice;
}

const NO_DEVICE_KEY = (): null => null;

export function useSettingsAiGatewayDeviceKey(
  input: AiGatewayDeviceKeyInput,
): AiGatewayDeviceKeyStatus | null {
  const useDeviceKey = useSettingsHost().useAiGatewayDeviceKey ?? NO_DEVICE_KEY;
  return useDeviceKey(input);
}

const NO_DEVICE_USE = (): null => null;

export function useSettingsAiGatewayDeviceUse(
  organizationId: string,
): AiGatewayDeviceUse | null {
  const useDeviceUse = useSettingsHost().useAiGatewayDeviceUse ?? NO_DEVICE_USE;
  return useDeviceUse(organizationId);
}

export function useSettingsMultipleAiGateways(): boolean {
  return useSettingsHost().useMultipleAiGateways?.() === true;
}

export function useSettingsBotModesEnabled(): boolean {
  return useSettingsHost().useBotModesEnabled?.() === true;
}

const noIssueTrackerOffers = (): readonly IssueTrackerOffer[] =>
  NO_ISSUE_TRACKER_OFFERS;

export function useSettingsIssueTrackerOffers(): readonly IssueTrackerOffer[] {
  const useOffers =
    useSettingsHost().useIssueTrackerOffers ?? noIssueTrackerOffers;
  return useOffers();
}

export function useSettingsPrivacy(): SettingsReplayPrivacy {
  return useSettingsHost().privacy;
}

export function SettingsLink(props: SettingsLinkProps): JSX.Element {
  const { Link } = useSettingsHost();
  return <Link {...props} />;
}

export function SettingsImage(props: SettingsImageProps): JSX.Element {
  const { Image } = useSettingsHost();
  return <Image {...props} />;
}
