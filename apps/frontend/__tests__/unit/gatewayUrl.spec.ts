const original = process.env.NEXT_PUBLIC_GATEWAY_URL;

// The setting is read when the module loads, so each case loads a fresh copy.
const downloadUrl = (gateway?: string) => {
  if (gateway === undefined) {
    delete process.env.NEXT_PUBLIC_GATEWAY_URL;
  } else {
    process.env.NEXT_PUBLIC_GATEWAY_URL = gateway;
  }
  let url = '';
  jest.isolateModules(() => {
    const { EXTERNAL_ROUTES } =
      jest.requireActual<typeof import('@auto-drive/ui')>('@auto-drive/ui');
    url = EXTERNAL_ROUTES.gatewayObjectDownload('cid');
  });
  return url;
};

describe('gatewayObjectDownload', () => {
  afterAll(() => {
    if (original === undefined) {
      delete process.env.NEXT_PUBLIC_GATEWAY_URL;
    } else {
      process.env.NEXT_PUBLIC_GATEWAY_URL = original;
    }
  });

  it.each([
    ['unset', undefined],
    ['empty, as in .env.sample', ''],
  ])('uses the mainnet gateway when the setting is %s', (_, gateway) => {
    expect(downloadUrl(gateway)).toBe('https://gateway.autonomys.xyz/file/cid');
  });

  it('uses the configured gateway', () => {
    expect(downloadUrl('https://gateway.example.test')).toBe(
      'https://gateway.example.test/file/cid',
    );
  });
});
