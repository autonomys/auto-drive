const MAX_LINES = 20;
const MAX_VALUE_LENGTH = 200;

const CONTENT_TYPES = ['application/csp-report', 'application/reports+json'];
const KEYWORD = /^[a-z][a-z-]{0,39}$/;
const WEB_PROTOCOLS = ['http:', 'https:', 'ws:', 'wss:'];

// react-json-view looks for the global object with Function('return this') on
// every page that shows metadata, and falls back to window when that fails.
const GLOBAL_OBJECT_PROBE = /\breturn this\s*}?\)?$/;

type Fields = Record<string, unknown>;

type Violation = {
  directive: unknown;
  blocked: unknown;
  source: unknown;
  page: unknown;
  sample: unknown;
};

const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const parseUrl = (value: unknown) => {
  if (typeof value !== 'string') return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

// The shape decides, not the content type: WebKit sends a single Reporting API
// report as application/csp-report.
const parseReport = (report: unknown): Violation[] => {
  if (!isFields(report)) return [];

  const legacy = report['csp-report'];
  if (isFields(legacy)) {
    return [
      {
        directive:
          legacy['effective-directive'] || legacy['violated-directive'],
        blocked: legacy['blocked-uri'],
        source: legacy['source-file'],
        page: legacy['document-uri'],
        sample: legacy['script-sample'],
      },
    ];
  }

  if (report.type !== 'csp-violation' || !isFields(report.body)) return [];
  const { effectiveDirective, blockedURL, sourceFile, documentURL, sample } =
    report.body;
  return [
    {
      directive: effectiveDirective,
      blocked: blockedURL,
      source: sourceFile,
      page: documentURL,
      sample,
    },
  ];
};

// A page path can hold a CID, a user id or whatever was typed into the search
// box, so only route names are logged as they are. next.config.mjs sets them.
const maskPath = (pathname: string) => {
  const routeSegments = process.env.ROUTE_SEGMENTS?.split(',') ?? [];
  return pathname
    .split('/')
    .map((segment) =>
      segment === '' || routeSegments.includes(segment) ? segment : '*',
    )
    .join('/');
};

const trimLocation = (value: unknown, appOrigin?: string) => {
  const url = parseUrl(value);
  if (!url) {
    return typeof value === 'string' && KEYWORD.test(value) ? value : undefined;
  }
  if (!WEB_PROTOCOLS.includes(url.protocol)) return url.protocol.slice(0, -1);
  if (url.origin !== appOrigin) return url.origin;
  return url.pathname.startsWith('/_next/static/')
    ? url.pathname
    : maskPath(url.pathname);
};

const toLogLine = ({ directive, blocked, source, page, sample }: Violation) => {
  // Older browsers send the whole directive, sources included.
  const name = typeof directive === 'string' ? directive.split(' ')[0] : '';
  if (!KEYWORD.test(name)) return [];

  if (
    blocked === 'eval' &&
    typeof sample === 'string' &&
    GLOBAL_OBJECT_PROBE.test(sample)
  ) {
    return [];
  }

  const appOrigin = parseUrl(page)?.origin;
  const trim = (location: unknown) =>
    trimLocation(location, appOrigin)?.slice(0, MAX_VALUE_LENGTH);
  const entry = {
    directive: name,
    blocked: trim(blocked),
    source: trim(source),
    page: trim(page),
  };
  return [`csp-report ${JSON.stringify(entry)}`];
};

/**
 * Turns the body of a CSP report request into log lines. The body comes from
 * an open endpoint, so anything that is not a violation is dropped.
 */
export const cspReportLines = (
  contentType: string | null,
  body: string,
): string[] => {
  const mediaType = contentType?.split(';')[0].trim().toLowerCase() ?? '';
  if (!CONTENT_TYPES.includes(mediaType)) return [];

  const parsed = parseJson(body);
  const reports = Array.isArray(parsed) ? parsed : [parsed];
  const lines = reports.flatMap(parseReport).flatMap(toLogLine);
  return Array.from(new Set(lines)).slice(0, MAX_LINES);
};
