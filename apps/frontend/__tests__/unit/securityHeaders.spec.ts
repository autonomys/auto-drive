import { NetworkId, evmChains } from '@auto-drive/ui';
import { mainnet, sepolia } from 'viem/chains';
import securityHeaders from '../../securityHeaders';

const policies = (
  env: NodeJS.ProcessEnv,
  options?: Parameters<typeof securityHeaders>[1],
) => {
  const parse = (value: string) =>
    Object.fromEntries(
      value.split('; ').map((directive) => {
        const [name, ...sources] = directive.split(' ');
        return [name, sources];
      }),
    );
  const headers = Object.fromEntries(
    securityHeaders(env, options).map(({ key, value }) => [key, value]),
  );
  return {
    enforced: parse(headers['Content-Security-Policy']),
    reportOnly: parse(headers['Content-Security-Policy-Report-Only']),
    raw: Object.values(headers).join('\n'),
  };
};

const origin = (url: string) => new URL(url).origin;
const keyword = (name: string) => `'${name}'`;

const previewDirectives = [
  'img-src',
  'media-src',
  'object-src',
  'frame-src',
  'connect-src',
];

// The endpoints are read from the environment when the module loads, so load a
// fresh copy with nothing set.
const defaults = () => {
  const env = jest.replaceProperty(process, 'env', {});
  let ui = {} as typeof import('@auto-drive/ui');
  jest.isolateModules(() => {
    ui = jest.requireActual('@auto-drive/ui');
  });
  env.restore();
  return {
    api: ui.networks[NetworkId.MAINNET]!,
    gateway: origin(ui.EXTERNAL_ROUTES.gatewayObjectDownload('cid')),
  };
};

describe('securityHeaders', () => {
  it('enforces only the directives that cannot change rendering', () => {
    expect(policies({}).enforced).toEqual({
      'frame-ancestors': [keyword('none')],
      'base-uri': [keyword('none')],
      'form-action': [
        keyword('self'),
        'https://accounts.google.com',
        'https://discord.com',
        'https://github.com',
      ],
    });
  });

  it('lets only the app itself frame a page it shows in a frame', () => {
    const framed = policies({}, { framedByApp: true });
    expect(framed.enforced).toEqual({
      ...policies({}).enforced,
      'frame-ancestors': [keyword('self')],
    });
    expect(framed.reportOnly).toEqual(policies({}).reportOnly);
  });

  it('frames StreamSaver from the app itself, not a third party', () => {
    const { reportOnly, raw } = policies({});
    expect(reportOnly['frame-src']).toContain(keyword('self'));
    expect(raw).not.toContain('jimmywarting');
  });

  it('reports on the hosts the bundle uses by default', () => {
    const { reportOnly } = policies({});
    const { api, gateway } = defaults();

    for (const url of [
      api.http,
      api.download,
      api.gql,
      evmChains[NetworkId.MAINNET].rpcUrls.default.http[0],
      mainnet.rpcUrls.default.http[0],
    ]) {
      expect(reportOnly['connect-src']).toContain(origin(url));
    }

    for (const directive of previewDirectives) {
      expect(reportOnly[directive]).toEqual(
        expect.arrayContaining(['blob:', gateway]),
      );
    }
  });

  it('takes only the origin of a configured endpoint', () => {
    const { reportOnly, raw } = policies({
      NEXT_PUBLIC_MAINNET_HTTP_URL: 'https://api.example.test/api',
      NEXT_PUBLIC_MAINNET_DOWNLOAD_URL: 'https://download.example.test/api',
      NEXT_PUBLIC_MAINNET_GQL_URL: 'https://api.example.test/v1/graphql',
      NEXT_PUBLIC_AUTH_API_URL: 'https://auth.example.test/prod',
      NEXT_PUBLIC_ETH_RPC_URL: 'https://rpc.example.test/v2/secret-key',
      NEXT_PUBLIC_USDC_TESTNET_CHAINS: 'true',
      NEXT_PUBLIC_ETH_SEPOLIA_RPC_URL: 'https://sepolia.example.test/key',
    });

    expect(reportOnly['connect-src']).toEqual(
      expect.arrayContaining([
        'https://api.example.test',
        'https://download.example.test',
        'https://auth.example.test',
        'https://rpc.example.test',
        'https://sepolia.example.test',
      ]),
    );
    const { api } = defaults();
    for (const url of [api.http, api.download]) {
      expect(reportOnly['connect-src']).not.toContain(origin(url));
    }
    expect(raw).not.toContain('secret-key');
    expect(raw).not.toContain('/key');
  });

  it('follows the configured gateway, by origin only', () => {
    const { reportOnly, raw } = policies({
      NEXT_PUBLIC_GATEWAY_URL: 'https://gateway.example.test/base/path',
    });

    for (const directive of previewDirectives) {
      expect(reportOnly[directive]).toContain('https://gateway.example.test');
    }
    expect(raw).not.toContain('/base/path');
    expect(raw).not.toContain(defaults().gateway);
  });

  it('refuses a relative gateway, which share links cannot use', () => {
    expect(() => policies({ NEXT_PUBLIC_GATEWAY_URL: '/gateway' })).toThrow(
      'Invalid URL',
    );
  });

  it('leaves a relative endpoint to self', () => {
    const relative = policies({
      NEXT_PUBLIC_MAINNET_HTTP_URL: '/api',
      NEXT_PUBLIC_MAINNET_DOWNLOAD_URL: '/download',
      NEXT_PUBLIC_MAINNET_GQL_URL: '/v1/graphql',
      NEXT_PUBLIC_ETH_RPC_URL: '/rpc',
    }).reportOnly['connect-src'];
    const { api } = defaults();
    const replaced = [
      api.http,
      api.download,
      api.gql,
      mainnet.rpcUrls.default.http[0],
    ].map(origin);

    expect(relative).toContain(keyword('self'));
    expect(relative).toEqual(
      policies({}).reportOnly['connect-src'].filter(
        (source) => !replaced.includes(source),
      ),
    );
  });

  it('adds the local and testnet endpoints only when they are switched on', () => {
    const extra = [
      'http://localhost:3000',
      origin(evmChains[NetworkId.LOCAL].rpcUrls.default.http[0]),
      origin(sepolia.rpcUrls.default.http[0]),
    ];

    for (const source of extra) {
      expect(policies({}).reportOnly['connect-src']).not.toContain(source);
    }
    expect(
      policies({
        NEXT_PUBLIC_ENV: 'local',
        NEXT_PUBLIC_USDC_TESTNET_CHAINS: 'true',
      }).reportOnly['connect-src'],
    ).toEqual(expect.arrayContaining(extra));
  });

  it('sends reports to the app itself, in both formats', () => {
    const endpoint = securityHeaders({}).find(
      ({ key }) => key === 'Reporting-Endpoints',
    );
    const { enforced, reportOnly } = policies({});

    expect(endpoint?.value).toBe('csp="/api/csp-report"');
    expect(reportOnly['report-to']).toEqual(['csp']);
    expect(reportOnly['report-uri']).toEqual(['/api/csp-report']);
    expect(reportOnly['script-src']).toContain(keyword('report-sample'));
    expect(enforced).not.toHaveProperty('report-uri');
  });

  it('allows eval for the development server only', () => {
    expect(policies({}).reportOnly['script-src']).not.toContain(
      keyword('unsafe-eval'),
    );
    expect(
      policies({ NODE_ENV: 'development' }).reportOnly['script-src'],
    ).toContain(keyword('unsafe-eval'));
  });
});
