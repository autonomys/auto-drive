import { POST } from 'app/api/csp-report/route';

const APP = 'https://explorer.example.test';
const CID = 'bafkr6ifsdcy22q4ljn2wlqcarksoyjmnt2iwkqlimtpafkqjvjzlmdgjty';
const REPORT_URI = 'application/csp-report';
const REPORTING_API = 'application/reports+json';

const reportUri = (fields: Record<string, unknown>) =>
  JSON.stringify({
    'csp-report': {
      'document-uri': `${APP}/mainnet/explorer/${CID}?token=secret#frag`,
      referrer: `${APP}/mainnet/drive/search/secret`,
      'effective-directive': 'connect-src',
      'original-policy': 'default-src https://secret.example.test',
      'blocked-uri': 'https://rpc.example.test/v2/secret-key?sig=secret',
      'source-file': `${APP}/_next/static/chunks/123-abc.js`,
      'script-sample': '',
      ...fields,
    },
  });

const violation = (fields: Record<string, unknown> = {}) => ({
  type: 'csp-violation',
  url: `${APP}/mainnet/drive/search/secret`,
  body: {
    documentURL: `${APP}/mainnet/drive/search/secret?q=secret`,
    effectiveDirective: 'img-src',
    blockedURL: 'https://img.example.test/secret.png?sig=secret',
    sourceFile: `${APP}/mainnet/drive/search/secret`,
    sample: '',
    ...fields,
  },
});

describe('POST /api/csp-report', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    process.env.ROUTE_SEGMENTS = 'api,auth,drive,explorer,search';
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
  });

  const logged = async (contentType: string, body: string) => {
    const response = await POST(
      new Request(`${APP}/api/csp-report`, {
        method: 'POST',
        headers: { 'content-type': contentType, cookie: 'session=secret' },
        body,
      }),
    );
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    return warn.mock.calls.map(([line]) => line as string);
  };

  const entries = async (contentType: string, body: string) =>
    (await logged(contentType, body)).map((line) =>
      JSON.parse(line.replace(/^csp-report /, '')),
    );

  it('logs one trimmed line for a report-uri report', async () => {
    const lines = await logged(REPORT_URI, reportUri({}));

    expect(lines).toEqual([
      'csp-report {"directive":"connect-src","blocked":"https://rpc.example.test","source":"/_next/static/chunks/123-abc.js","page":"/*/explorer/*"}',
    ]);
  });

  it('logs one trimmed line per violation in a Reporting API batch', async () => {
    const body = JSON.stringify([
      violation(),
      violation(),
      violation({ effectiveDirective: 'frame-src' }),
      { ...violation({ effectiveDirective: 'font-src' }), type: 'deprecation' },
    ]);

    const lines = await logged(`${REPORTING_API}; charset=utf-8`, body);

    expect(lines).toEqual([
      'csp-report {"directive":"img-src","blocked":"https://img.example.test","source":"/*/drive/search/*","page":"/*/drive/search/*"}',
      'csp-report {"directive":"frame-src","blocked":"https://img.example.test","source":"/*/drive/search/*","page":"/*/drive/search/*"}',
    ]);
    expect(lines.join()).not.toContain('secret');
  });

  it('reads the single Reporting API report WebKit sends as csp-report', async () => {
    const body = JSON.stringify(
      violation({ blockedURL: 'https://rpc.example.test:443/secret' }),
    );

    expect(await logged(REPORT_URI, body)).toEqual([
      'csp-report {"directive":"img-src","blocked":"https://rpc.example.test","source":"/*/drive/search/*","page":"/*/drive/search/*"}',
    ]);
  });

  it.each([
    ['inline', 'inline'],
    ['data', 'data'],
    [`blob:${APP}/0f9c-secret`, 'blob'],
    ['chrome-extension://secretid/inpage.js', 'chrome-extension'],
    ['wss://relay.example.test/?key=secret', 'wss://relay.example.test'],
    ['https://user:secret@host.example.test/', 'https://host.example.test'],
    [`${APP}/api/auth/secret`, '/api/auth/*'],
    ['not a url\ncsp-report forged', undefined],
    [42, undefined],
  ])('reduces the blocked location %j to %j', async (blocked, expected) => {
    const [entry] = await entries(
      REPORT_URI,
      reportUri({ 'blocked-uri': blocked }),
    );

    expect(entry.blocked).toBe(expected);
  });

  it('takes only the name of a directive sent with its sources', async () => {
    const [entry] = await entries(
      REPORT_URI,
      reportUri({
        'effective-directive': undefined,
        'violated-directive': 'script-src https: https://secret.example.test',
      }),
    );

    expect(entry.directive).toBe('script-src');
  });

  it('drops only the eval the JSON viewer is known to make', async () => {
    const evalReport = (sample: string) =>
      violation({
        effectiveDirective: 'script-src',
        blockedURL: 'eval',
        sample,
      });
    const probe = '(function anonymous(\n) {\nreturn this\n})';

    expect(
      await logged(REPORTING_API, JSON.stringify([evalReport(probe)])),
    ).toEqual([]);
    expect(
      await logged(
        REPORT_URI,
        reportUri({ 'blocked-uri': 'eval', 'script-sample': probe }),
      ),
    ).toEqual([]);

    // Chrome cuts samples at 40 characters, so the last two are how it reports
    // "f();return this" and "abc;return this.secret.value()".
    for (const sample of [
      '',
      'alert(1)',
      'return this.secret',
      '(function anonymous(\n) {\nf();return this',
      '(function anonymous(\n) {\nabc;return this',
    ]) {
      warn.mockClear();
      const lines = await logged(
        REPORTING_API,
        JSON.stringify([evalReport(sample)]),
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('"blocked":"eval"');
      expect(lines[0]).not.toContain('sample');
    }
  });

  it.each([
    [REPORT_URI, ''],
    [REPORT_URI, '{"csp-report":'],
    [REPORT_URI, 'null'],
    [REPORT_URI, '[]'],
    [REPORT_URI, '{"csp-report":[]}'],
    [REPORT_URI, '{"csp-report":{}}'],
    [REPORT_URI, reportUri({ 'effective-directive': 'x\ncsp-report forged' })],
    [REPORTING_API, '{}'],
    [REPORTING_API, '[null, 1, "x", [], {"type":"csp-violation"}]'],
    ['application/json', reportUri({})],
    ['constructor', reportUri({})],
  ])('logs nothing for a malformed %s body: %s', async (contentType, body) => {
    expect(await logged(contentType, body)).toEqual([]);
  });

  it('stops reading a body over the size cap and logs none of it', async () => {
    let chunks = 0;
    const large = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        chunks += 1;
        controller.enqueue(new TextEncoder().encode('secret'.repeat(1000)));
        if (chunks === 100) controller.close();
      },
    });
    const request = {
      headers: new Headers({ 'content-type': REPORT_URI }),
      body: large,
    } as Request;

    const response = await POST(request);

    expect(response.status).toBe(204);
    expect(chunks).toBeLessThan(15);
    expect(warn.mock.calls).toEqual([['csp-report dropped: body too large']]);
  });

  it('accepts a body just under the size cap', async () => {
    const padding = 'x'.repeat(64 * 1024 - reportUri({ padding: '' }).length);
    const body = reportUri({ padding });

    expect(body).toHaveLength(64 * 1024);
    expect(await entries(REPORT_URI, body)).toHaveLength(1);
  });

  it('limits the lines and the line length one request can write', async () => {
    const host = `https://${'a'.repeat(300)}.example.test`;
    const body = JSON.stringify(
      Array.from({ length: 50 }, (_, index) =>
        violation({
          blockedURL: host,
          effectiveDirective: `x${'-'.repeat(index % 30)}`,
        }),
      ),
    );

    const lines = await logged(REPORTING_API, body);

    expect(lines).toHaveLength(20);
    for (const line of lines) expect(line.length).toBeLessThan(400);
  });

  it('masks the whole path when the route names are missing', async () => {
    delete process.env.ROUTE_SEGMENTS;

    const [entry] = await entries(REPORT_URI, reportUri({}));

    expect(entry.page).toBe('/*/*/*');
  });
});
