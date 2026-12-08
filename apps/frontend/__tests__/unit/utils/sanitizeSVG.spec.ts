/** @jest-environment jsdom */
import { describe, expect, it } from '@jest/globals';
import DOMPurify from 'dompurify';
import { sanitizeHTML } from '../../../src/utils/sanitizeHTML';
import { sanitizeSVG } from '../../../src/utils/sanitizeSVG';

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const XMLNS = `xmlns="${SVG_NS}"`;
const XMLNS_XLINK = `xmlns:xlink="${XLINK_NS}"`;
const PNG = 'data:image/png;base64,iVBORw0KGgo=';

const ORDINARY: Record<string, string> = {
  shapes: `<svg ${XMLNS} viewBox="0 0 10 10"><rect x="1" y="1" width="8" height="8" fill="#f00"/><circle cx="5" cy="5" r="3"/><path d="M0 0L10 10"/></svg>`,
  gradient: `<svg ${XMLNS} width="10" height="10"><defs><linearGradient id="g"><stop offset="0" stop-color="#f00"/><stop offset="1" stop-color="#00f"/></linearGradient></defs><rect width="10" height="10" fill="url(#g)"/></svg>`,
  style: `<svg ${XMLNS}><style><![CDATA[g > .a { fill: #0f0 }]]></style><g><rect class="a" width="1" height="1"/></g></svg>`,
  effects: `<svg ${XMLNS}><defs><clipPath id="c"><circle r="4"/></clipPath><mask id="m"><rect width="9" height="9" fill="#fff"/></mask><filter id="f"><feGaussianBlur stdDeviation="1"/></filter></defs><rect width="9" height="9" clip-path="url(#c)" mask="url(#m)" filter="url(#f)"/></svg>`,
  propertyNameIds: `<svg ${XMLNS}><defs><filter id="blur"><feGaussianBlur stdDeviation="2"/></filter><circle id="body" r="2"/></defs><rect width="9" height="9" filter="url(#blur)"/><use href="#body"/></svg>`,
  rasterImage: `<svg ${XMLNS} ${XMLNS_XLINK}><image width="1" height="1" href="${PNG}"/><image width="1" height="1" xlink:href="${PNG}"/></svg>`,
  use: `<svg ${XMLNS} ${XMLNS_XLINK}><defs><circle id="dot" r="2"/></defs><use href="#dot"/><use xlink:href="#dot" x="5"/></svg>`,
  prologAndDoctype: `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg ${XMLNS}><rect width="1" height="1"/></svg>\n`,
  doctypeWithEntities: `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [\n\t<!ENTITY ns_extend "http://ns.adobe.com/Extensibility/1.0/">\n\t<!ENTITY ns_ai "http://ns.adobe.com/AdobeIllustrator/10.0/">\n]>\n<svg xmlns:x="&ns_extend;" xmlns:i="&ns_ai;" ${XMLNS}><rect width="1" height="1"/></svg>\n`,
  nonBreakingSpace: `<svg ${XMLNS}><text font-family="Fira\u00a0Sans" y="9">a\u00a0b&#160;c</text></svg>`,
  entityValues: `<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [\n\t<!ENTITY color "red">\n\t<!ENTITY st0 "fill:#FF0000;">\n\t<!ENTITY label "Total sales">\n]>\n<svg ${XMLNS}><rect width="9" height="9" fill="&color;"/><path style="&st0;" d="M0 0h9v9z"/><text y="9">&label;</text></svg>\n`,
  entityNamespaces: `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [\n\t<!ENTITY ns_svg "${SVG_NS}">\n\t<!ENTITY ns_xlink "${XLINK_NS}">\n]>\n<svg version="1.1" xmlns="&ns_svg;" xmlns:xlink="&ns_xlink;"><defs><circle id="dot" r="2"/></defs><use xlink:href="#dot"/></svg>\n`,
  editorNamespaces: `<svg ${XMLNS} xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" inkscape:version="1.3"><sodipodi:namedview pagecolor="#ffffff"><inkscape:grid type="xygrid"/></sodipodi:namedview><g inkscape:label="Layer 1" inkscape:groupmode="layer"><rect width="1" height="1"/></g></svg>`,
};

const ACTIVE: Record<string, string> = {
  'a script element': `<svg ${XMLNS}><script>window.ran = true</script><rect width="1" height="1"/></svg>`,
  'an onload attribute on the root': `<svg ${XMLNS} onload="window.ran = true"><rect width="1" height="1"/></svg>`,
  'an onerror attribute': `<svg ${XMLNS}><image href="missing.png" onerror="window.ran = true"/></svg>`,
  'an onbegin attribute': `<svg ${XMLNS}><rect width="1" height="1"><animate attributeName="x" dur="1s" onbegin="window.ran = true"/></rect></svg>`,
  'HTML inside a foreignObject': `<svg ${XMLNS}><foreignObject width="9" height="9"><body xmlns="http://www.w3.org/1999/xhtml"><iframe src="javascript:window.ran = true"></iframe><img src="missing.png" onerror="window.ran = true"/></body></foreignObject></svg>`,
  'a script element with a data href': `<svg ${XMLNS} ${XMLNS_XLINK}><script href="data:text/javascript,window.ran = true"/><script xlink:href="data:text/javascript,window.ran = true"/></svg>`,
  'a script element in the XHTML namespace': `<svg ${XMLNS}><x:script xmlns:x="http://www.w3.org/1999/xhtml">window.ran = true</x:script><script xmlns="http://www.w3.org/1999/xhtml">window.ran = true</script></svg>`,
  'a script element in a DOCTYPE entity': `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY e "<script xmlns='${SVG_NS}'>window.ran = true</script>">]><svg ${XMLNS}>&e;<rect width="1" height="1"/></svg>`,
  'a javascript: link': `<svg ${XMLNS} ${XMLNS_XLINK}><a href="javascript:window.ran = true"><rect width="1" height="1"/></a><a xlink:href="javascript:window.ran = true"><rect width="1" height="1"/></a></svg>`,
  'a javascript: link written as a DOCTYPE entity': `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY u "javascript:window.ran = true">]><svg ${XMLNS} ${XMLNS_XLINK}><a href="&u;"><rect width="1" height="1"/></a><a xlink:href="&u;"><rect width="1" height="1"/></a></svg>`,
  'a stylesheet processing instruction': `<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="data:text/xsl,x"?><svg ${XMLNS}><?xml-stylesheet type="text/css" href="https://example.com/a.css"?><rect width="1" height="1"/></svg>`,
};

const parseSVG = (text: string): Document => {
  const document = new DOMParser().parseFromString(text, 'image/svg+xml');
  expect(document.getElementsByTagName('parsererror')).toHaveLength(0);
  expect(document.documentElement.localName).toBe('svg');
  expect(document.documentElement.namespaceURI).toBe(SVG_NS);
  return document;
};

const sanitized = (svg: string): Document => parseSVG(sanitizeSVG(svg));

const elementsOf = (document: Document): Element[] =>
  Array.from(document.getElementsByTagName('*'));

describe('sanitizeSVG', () => {
  it.each(Object.entries(ACTIVE))('removes %s', (_, svg) => {
    const elements = elementsOf(sanitized(svg));
    const attributes = elements.flatMap((element) =>
      Array.from(element.attributes),
    );

    expect(
      elements
        .map((element) => element.localName.toLowerCase())
        .filter((name) => name === 'script' || name === 'foreignobject'),
    ).toEqual([]);
    expect(
      attributes
        .filter(
          ({ name, value }) => /^on/i.test(name) || /javascript:/i.test(value),
        )
        .map(({ name }) => name),
    ).toEqual([]);
    expect(sanitizeSVG(svg)).not.toMatch(/<script|javascript:|<\?/i);
  });

  it('keeps a use reference only when it points into the same file', () => {
    const uses = sanitized(
      `<svg ${XMLNS} ${XMLNS_XLINK}><defs><circle id="dot" r="2"/></defs>` +
        `<use href="${PNG}#dot"/>` +
        '<use href="https://example.com/sprite.svg#dot"/>' +
        '<use xlink:href="https://example.com/sprite.svg#dot"/>' +
        '<use href="#dot"/></svg>',
    ).getElementsByTagName('use');

    expect(
      Array.from(uses).map((use) => [
        use.getAttribute('href'),
        use.getAttributeNS(XLINK_NS, 'href'),
      ]),
    ).toEqual([
      [null, null],
      [null, null],
      [null, null],
      ['#dot', null],
    ]);
  });

  it.each(Object.entries(ORDINARY))(
    'returns the %s sample as a well-formed SVG document',
    (_, svg) => {
      const output = sanitizeSVG(svg);

      parseSVG(output);
      expect(output.startsWith('<svg')).toBe(true);
    },
  );

  it('keeps shapes and their attributes', () => {
    const document = sanitized(ORDINARY.shapes);

    expect(document.documentElement.getAttribute('viewBox')).toBe('0 0 10 10');
    expect(document.querySelector('rect')?.getAttribute('fill')).toBe('#f00');
    expect(document.querySelector('circle')?.getAttribute('r')).toBe('3');
    expect(document.querySelector('path')?.getAttribute('d')).toBe(
      'M0 0L10 10',
    );
  });

  it('keeps gradients, clip paths, masks and filters with their references', () => {
    const gradient = sanitized(ORDINARY.gradient);
    const effects = sanitized(ORDINARY.effects);
    const clipped = effects.querySelector('svg > rect');

    expect(gradient.querySelectorAll('linearGradient#g > stop')).toHaveLength(
      2,
    );
    expect(gradient.querySelector('svg > rect')?.getAttribute('fill')).toBe(
      'url(#g)',
    );
    expect(effects.querySelector('clipPath#c > circle')).not.toBeNull();
    expect(effects.querySelector('mask#m > rect')).not.toBeNull();
    expect(effects.querySelector('filter#f > feGaussianBlur')).not.toBeNull();
    expect(clipped?.getAttribute('clip-path')).toBe('url(#c)');
    expect(clipped?.getAttribute('mask')).toBe('url(#m)');
    expect(clipped?.getAttribute('filter')).toBe('url(#f)');
  });

  it('keeps ids that are also DOM property names', () => {
    const document = sanitized(ORDINARY.propertyNameIds);

    expect(document.querySelector('filter#blur')).not.toBeNull();
    expect(document.querySelector('circle#body')).not.toBeNull();
  });

  it('keeps a style element and its rules', () => {
    const document = sanitized(ORDINARY.style);

    expect(document.querySelector('style')?.textContent).toBe(
      'g > .a { fill: #0f0 }',
    );
    expect(document.querySelector('rect')?.getAttribute('class')).toBe('a');
  });

  it('keeps use references into the same file and embedded raster images', () => {
    const [byHref, byXlink] = Array.from(
      sanitized(ORDINARY.use).getElementsByTagName('use'),
    );
    const [imageByHref, imageByXlink] = Array.from(
      sanitized(ORDINARY.rasterImage).getElementsByTagName('image'),
    );

    expect(byHref.getAttribute('href')).toBe('#dot');
    expect(byXlink.getAttributeNS(XLINK_NS, 'href')).toBe('#dot');
    expect(imageByHref.getAttribute('href')).toBe(PNG);
    expect(imageByXlink.getAttributeNS(XLINK_NS, 'href')).toBe(PNG);
  });

  it('keeps non-breaking spaces in text and attribute values', () => {
    const text = sanitized(ORDINARY.nonBreakingSpace).querySelector('text');

    expect(text?.textContent).toBe('a\u00a0b\u00a0c');
    expect(text?.getAttribute('font-family')).toBe('Fira\u00a0Sans');
  });

  it('resolves entities declared in the DOCTYPE', () => {
    const values = sanitized(ORDINARY.entityValues);
    const [use] = Array.from(
      sanitized(ORDINARY.entityNamespaces).getElementsByTagName('use'),
    );

    expect(values.querySelector('rect')?.getAttribute('fill')).toBe('red');
    expect(values.querySelector('path')?.getAttribute('style')).toBe(
      'fill:#FF0000;',
    );
    expect(values.querySelector('text')?.textContent).toBe('Total sales');
    expect(use.getAttributeNS(XLINK_NS, 'href')).toBe('#dot');
  });

  it('keeps the drawing of a file that carries editor namespaces', () => {
    const document = sanitized(ORDINARY.editorNamespaces);

    expect(document.querySelector('svg > g > rect')).not.toBeNull();
  });

  it('returns an empty string when there is no svg element', () => {
    expect(sanitizeSVG('<?xml version="1.0"?><note>text</note>')).toBe('');
  });

  it('returns an empty string for input that is not well-formed XML', () => {
    expect(sanitizeSVG(`<svg ${XMLNS}><rect width="1" height="1"></svg>`)).toBe(
      '',
    );
  });

  it('leaves no hook behind on the DOMPurify instance sanitizeHTML uses', () => {
    sanitizeSVG(ORDINARY.use);

    expect(DOMPurify.removeHook('afterSanitizeAttributes')).toBeUndefined();
    expect(sanitizeHTML('<a href="https://example.com/">link</a>')).toBe(
      '<a href="https://example.com/">link</a>',
    );
  });
});
