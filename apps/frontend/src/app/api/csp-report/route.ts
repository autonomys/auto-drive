import { cspReportLines } from 'utils/cspReport';

const MAX_BODY_BYTES = 64 * 1024;

const readBody = async (request: Request): Promise<string | null> => {
  const reader = request.body?.getReader();
  if (!reader) return '';

  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
};

export const POST = async (request: Request) => {
  const body = await readBody(request);
  const lines =
    body === null
      ? ['csp-report dropped: body too large']
      : cspReportLines(request.headers.get('content-type'), body);
  lines.forEach((line) => console.warn(line));

  // The same answer for bad input, because Chrome resends a report that fails.
  return new Response(null, { status: 204 });
};
