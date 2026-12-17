import { EXTERNAL_ROUTES, Network, NetworkId, evmChains } from '@auto-drive/ui';
import { mainnet, sepolia } from 'viem/chains';
import securityHeaders from '../../securityHeaders';

const policies = (env: NodeJS.ProcessEnv) => {
  const parse = (value: string) =>
    Object.fromEntries(
      value.split('; ').map((directive) => {
        const [name, ...sources] = directive.split(' ');
        return [name, sources];
      }),
    );
  const headers = Object.fromEntries(
    securityHeaders(env).map(({ key, value }) => [key, value]),
  );
  return {
    enforced: parse(headers['Content-Security-Policy']),
    reportOnly: parse(headers['Content-Security-Policy-Report-Only']),
    raw: Object.values(headers).join('\n'),
  };
};

const origin = (url: string) => new URL(url).origin;
const keyword = (name: string) => `'${name}'`;

// The endpoints are read from the environment when the module loads, so load a
// fresh copy with nothing set.
const defaultApi = () => {
  const env = jest.replaceProperty(process, 'env', {});
  let networks: Partial<Record<NetworkId, Network>> = {};
  jest.isolateModules(() => {
    ({ networks } =
      jest.requireActual<typeof import('@auto-drive/ui')>('@auto-drive/ui'));
  });
  env.restore();
  return networks[NetworkId.MAINNET]!;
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

  it('reports on the hosts the bundle uses by default', () => {
    const { reportOnly } = policies({});
    const api = defaultApi();

    for (const url of [
      api.http,
      api.download,
      api.gql,
      evmChains[NetworkId.MAINNET].rpcUrls.default.http[0],
      mainnet.rpcUrls.default.http[0],
    ]) {
      expect(reportOnly['connect-src']).toContain(origin(url));
    }

    const gateway = origin(EXTERNAL_ROUTES.gatewayObjectDownload('cid'));
    for (const directive of [
      'img-src',
      'media-src',
      'object-src',
      'frame-src',
      'connect-src',
    ]) {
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
    const api = defaultApi();
    for (const url of [api.http, api.download]) {
      expect(reportOnly['connect-src']).not.toContain(origin(url));
    }
    expect(raw).not.toContain('secret-key');
    expect(raw).not.toContain('/key');
  });

  it('leaves a relative endpoint to self', () => {
    const relative = policies({
      NEXT_PUBLIC_MAINNET_HTTP_URL: '/api',
      NEXT_PUBLIC_MAINNET_DOWNLOAD_URL: '/download',
      NEXT_PUBLIC_MAINNET_GQL_URL: '/v1/graphql',
      NEXT_PUBLIC_ETH_RPC_URL: '/rpc',
    }).reportOnly['connect-src'];
    const api = defaultApi();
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

  it('allows eval for the development server only', () => {
    expect(policies({}).reportOnly['script-src']).not.toContain(
      keyword('unsafe-eval'),
    );
    expect(
      policies({ NODE_ENV: 'development' }).reportOnly['script-src'],
    ).toContain(keyword('unsafe-eval'));
  });
});
