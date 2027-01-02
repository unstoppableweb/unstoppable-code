import {
  DEFAULT_SPEECH_MODEL,
  RELEASE_SPEECH_MODEL_BASE_URL,
} from '@canopy/core-runtime/dictation';
import {
  SPEECH_MODEL_PROXY_REVISION,
  type CanopyCallerDescriptor,
  type DictationModelStatus,
  type SpeechModelProxy,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonSpeechModelsRoute,
  type DaemonSpeechModelsClient,
} from '../../voice/daemon-speech-models-route';
import { parseProxyRules } from '../../voice/speech-download-proxies';

const ORIGIN = new URL(String(RELEASE_SPEECH_MODEL_BASE_URL)).origin;
const CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'desktop-window-1',
  authorityId: 'local',
  interfaceKind: 'desktop',
  grants: [],
};
const STATUS: DictationModelStatus = {
  state: 'downloading',
  model: {
    id: DEFAULT_SPEECH_MODEL.id,
    displayName: DEFAULT_SPEECH_MODEL.displayName,
    architecture: DEFAULT_SPEECH_MODEL.architecture,
    language: DEFAULT_SPEECH_MODEL.language,
    sizeBytes: DEFAULT_SPEECH_MODEL.sizeBytes,
    license: DEFAULT_SPEECH_MODEL.license,
  },
  progress: { receivedBytes: 0, totalBytes: 1 },
  failure: null,
  sourceConfigured: true,
  extraFilesStored: false,
  revision: 1,
};

export function registerSpeechModelProxyRouteSuite(): void {
  describe('The proxy sent with a speech model download', () => {
    it.each([
      ['DIRECT', [{ kind: 'direct' }]],
      [
        'PROXY proxy.test:8080; SOCKS5 [::1]:1080; DIRECT',
        [
          { kind: 'http', host: 'proxy.test', port: 8080 },
          { kind: 'socks5', host: '::1', port: 1080 },
          { kind: 'direct' },
        ],
      ],
      [
        'HTTPS proxy.test:443;SOCKS old.test:1080',
        [
          { kind: 'https', host: 'proxy.test', port: 443 },
          { kind: 'socks4', host: 'old.test', port: 1080 },
        ],
      ],
      ['QUIC proxy.test:443', []],
    ])('reads the system answer %s', (rules, hops) => {
      expect(parseProxyRules(ORIGIN, rules)).toEqual({ origin: ORIGIN, hops });
    });

    it.each([
      ['asks for it again on each try', SPEECH_MODEL_PROXY_REVISION, true],
      ['leaves it out for an older service', 1, false],
    ])('%s', async (_name, revision, sent) => {
      const received: unknown[] = [];
      const answers = ['PROXY first.test:1', 'PROXY second.test:2'];
      const session = {
        query: () => Promise.reject(new Error('Not asked.')),
        instruction: (_operation: string, params: unknown) => {
          received.push(params);
          return Promise.resolve(STATUS);
        },
        signal: new AbortController().signal,
        manifest: {
          has: () => true,
          schemaRevisions: new Map([
            ['core.dictation.model.install', revision],
          ]),
        },
      } as unknown as DaemonSpeechModelsClient;
      const route = createDaemonSpeechModelsRoute({
        reachable: () => true,
        session: () => Promise.resolve(session),
        unreachableReason: () => null,
        accountAdmission: {
          identity: () => Promise.resolve(undefined),
          refused: () => true,
          fence: () => Promise.resolve(undefined),
        },
        warm: () => Promise.resolve(),
      });

      const downloadProxies = (): Promise<SpeechModelProxy[]> => {
        const proxy = parseProxyRules(ORIGIN, answers.shift() ?? '');
        return Promise.resolve(proxy ? [proxy] : []);
      };
      await route.dictationInstall('user', CALLER, downloadProxies);
      await route.dictationInstall('user', CALLER, downloadProxies);

      const proxied = (host: string, port: number): unknown => ({
        trigger: 'user',
        proxies: [{ origin: ORIGIN, hops: [{ kind: 'http', host, port }] }],
      });
      expect(received).toEqual(
        sent
          ? [proxied('first.test', 1), proxied('second.test', 2)]
          : [{ trigger: 'user' }, { trigger: 'user' }],
      );
    });
  });
}
