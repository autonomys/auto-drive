import DOMPurify from 'dompurify';

// Returns the sanitised root <svg> as an XML document, or an empty string when
// there is none. DOMPurify's own string output is HTML, which an XML parser
// rejects for ordinary files: U+00A0 is written as &nbsp;, and text left over
// from a DOCTYPE's internal subset lands outside the root element.
export const sanitizeSVG = (svg: string): string => {
  // sanitizeHTML shares this DOMPurify instance, so the hook is registered
  // only for the duration of the call.
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.localName !== 'use') return;
    for (const name of ['href', 'xlink:href']) {
      const value = node.getAttribute(name);
      if (value !== null && !value.startsWith('#')) node.removeAttribute(name);
    }
  });
  try {
    const sanitized = DOMPurify.sanitize(svg, {
      USE_PROFILES: { svg: true, svgFilters: true },
      ADD_TAGS: ['use'],
      RETURN_DOM_FRAGMENT: true,
    });
    const root = sanitized.querySelector('svg');
    return root ? new XMLSerializer().serializeToString(root) : '';
  } finally {
    DOMPurify.removeHook('afterSanitizeAttributes');
  }
};
