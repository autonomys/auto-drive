// @ts-check
/* eslint-env node */

// Hosts here mirror what the client bundle talks to: the API defaults in
// packages/ui/src/constants/networks.ts, the Auto EVM RPCs in evm.ts, the
// gateway in routes.ts, and viem's default Ethereum RPCs. Env values are read
// exactly as the bundle reads them.
const GATEWAY = 'https://gateway.autonomys.xyz';
const AUTO_EVM_MAINNET = 'https://auto-evm.mainnet.autonomys.xyz';
const AUTO_EVM_CHRONOS = 'https://auto-evm.chronos.autonomys.xyz';
const ETH_MAINNET_RPC = 'https://eth.merkle.io';
const ETH_SEPOLIA_RPC = 'https://sepolia.drpc.org';

// Stands in for the app's own origin when an endpoint is a relative path.
const SAME_ORIGIN = 'http://same-origin.invalid';

const REPORT_PATH = '/api/csp-report';
const REPORT_ENDPOINT = 'csp';

/** @param {string} url */
const origin = (url) => new URL(url, SAME_ORIGIN).origin;

/** @param {string} name */
const keyword = (name) => `'${name}'`;

// Previews load plain files from the gateway and decoded ones from blob: URLs.
// Chrome checks a PDF <embed> against frame-src as well as object-src, and
// WebKit's PDF viewer fetches the embedded data under connect-src.
/** @param {NodeJS.ProcessEnv} env */
const previewSources = (env) => [
  'blob:',
  // Share links need a full URL, so a relative gateway is an error here.
  new URL(env.NEXT_PUBLIC_GATEWAY_URL || GATEWAY).origin,
];

/** @param {NodeJS.ProcessEnv} env */
const appOrigins = (env) => {
  const origins = [
    env.NEXT_PUBLIC_MAINNET_HTTP_URL ||
      'https://mainnet.auto-drive.autonomys.xyz/api',
    env.NEXT_PUBLIC_MAINNET_DOWNLOAD_URL ||
      'https://public.auto-drive.autonomys.xyz/api',
    env.NEXT_PUBLIC_MAINNET_GQL_URL ||
      'https://mainnet.auto-drive.autonomys.xyz/hasura/v1/graphql',
    env.NEXT_PUBLIC_AUTH_API_URL || 'http://localhost:3030',
    AUTO_EVM_MAINNET,
    env.NEXT_PUBLIC_ETH_RPC_URL || ETH_MAINNET_RPC,
  ];
  if (env.NEXT_PUBLIC_USDC_TESTNET_CHAINS === 'true') {
    origins.push(env.NEXT_PUBLIC_ETH_SEPOLIA_RPC_URL || ETH_SEPOLIA_RPC);
  }
  if (env.NEXT_PUBLIC_ENV === 'local') {
    origins.push(
      env.NEXT_PUBLIC_LOCAL_RPC_URL || 'http://localhost:3000',
      env.NEXT_PUBLIC_LOCAL_DOWNLOAD_URL || 'http://localhost:3030',
      env.NEXT_PUBLIC_LOCAL_GQL_URL || 'http://localhost:6565/v1/graphql',
      AUTO_EVM_CHRONOS,
    );
  }
  return [...new Set(origins.map(origin))].filter(
    (source) => source !== SAME_ORIGIN,
  );
};

/** @param {Record<string, string[]>} directives */
const serialize = (directives) =>
  Object.entries(directives)
    .map(([name, sources]) => [name, ...sources].join(' '))
    .join('; ');

/**
 * Defence in depth for the app's own pages. The enforced policy holds only
 * directives that cannot affect rendering. The report-only policy describes
 * everything the app is expected to load, so that violations show what a
 * stricter enforced policy would break before it is turned on.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ framedByApp?: boolean }} [options] for pages the app shows in a
 *   frame of its own
 * @returns {{ key: string, value: string }[]}
 */
const securityHeaders = (env = process.env, { framedByApp = false } = {}) => {
  const previews = previewSources(env);

  const enforced = {
    'frame-ancestors': [keyword(framedByApp ? 'self' : 'none')],
    'base-uri': [keyword('none')],
    // next-auth's built-in sign-in page posts to itself and then redirects to
    // the provider, and Chrome applies form-action to that redirect.
    'form-action': [
      keyword('self'),
      'https://accounts.google.com',
      'https://discord.com',
      'https://github.com',
    ],
  };

  const reportOnly = {
    'default-src': [keyword('self')],
    // Next.js and the theme script are inline, CID hashing compiles
    // WebAssembly, and `next dev` also needs eval.
    'script-src': [
      keyword('self'),
      keyword('unsafe-inline'),
      keyword('wasm-unsafe-eval'),
      // Lets the report endpoint recognise one known, harmless eval.
      keyword('report-sample'),
      ...(env.NODE_ENV === 'development' ? [keyword('unsafe-eval')] : []),
    ],
    'style-src': [keyword('self'), keyword('unsafe-inline')],
    'img-src': [
      keyword('self'),
      'data:',
      ...previews,
      // Profile pictures, and the provider logos on next-auth's sign-in page.
      'https://*.googleusercontent.com',
      'https://avatars.githubusercontent.com',
      'https://cdn.discordapp.com',
      'https://authjs.dev',
    ],
    'font-src': [keyword('self')],
    'connect-src': [
      keyword('self'),
      ...appOrigins(env),
      ...previews,
      // Wallet connection (RainbowKit, WalletConnect, Coinbase, MetaMask).
      'https://*.walletconnect.org',
      'wss://relay.walletconnect.org',
      'https://*.walletconnect.com',
      'https://api.web3modal.org',
      'https://*.coinbase.com',
      'https://www.walletlink.org',
      'wss://www.walletlink.org',
      'https://metamask-sdk.api.cx.metamask.io',
      'wss://metamask-sdk.api.cx.metamask.io',
    ],
    'media-src': previews,
    'object-src': previews,
    'frame-src': [
      ...previews,
      // StreamSaver's download helper page.
      keyword('self'),
      'https://verify.walletconnect.org',
      'https://verify.walletconnect.com',
    ],
    'worker-src': [keyword('self')],
    'manifest-src': [keyword('self')],
    // Browsers that know report-to ignore report-uri.
    'report-uri': [REPORT_PATH],
    'report-to': [REPORT_ENDPOINT],
  };

  return [
    { key: 'Content-Security-Policy', value: serialize(enforced) },
    {
      key: 'Content-Security-Policy-Report-Only',
      value: serialize(reportOnly),
    },
    {
      key: 'Reporting-Endpoints',
      value: `${REPORT_ENDPOINT}="${REPORT_PATH}"`,
    },
  ];
};

module.exports = securityHeaders;
