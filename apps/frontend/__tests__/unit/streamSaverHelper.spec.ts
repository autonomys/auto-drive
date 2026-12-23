import { readFileSync } from 'node:fs';
import path from 'node:path';

const served = (file: string) =>
  readFileSync(path.join(__dirname, '../../public/streamsaver', file), 'utf8');
const installed = (file: string) =>
  readFileSync(require.resolve(`streamsaver/${file}`), 'utf8');

const ORIGIN_CHECK = `
  // Added to this copy: only the app's own pages may use it.
  if (event.origin !== location.origin) return
`;

describe("StreamSaver's helper files in public/streamsaver", () => {
  it('serve the installed service worker unchanged', () => {
    expect(served('sw.js')).toBe(installed('sw.js'));
  });

  it('serve the installed helper page with only a same-origin check added', () => {
    expect(served('mitm.html')).toContain(ORIGIN_CHECK);
    expect(served('mitm.html').replace(ORIGIN_CHECK, '')).toBe(
      installed('mitm.html'),
    );
  });
});
