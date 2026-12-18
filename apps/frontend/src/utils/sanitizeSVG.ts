import DOMPurify from 'dompurify';

// Returns the sanitised root <svg> as an XML document, or an empty string when
// the input is not well-formed XML or has no <svg>. The input is parsed as XML
// here because DOMPurify parses a string as HTML, which does not resolve the
// entities a DOCTYPE declares and does not serialise back to well-formed XML.
export const sanitizeSVG = (svg: string): string => {
  const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml');
  if (parsed.getElementsByTagName('parsererror').length > 0) return '';

  // DOMPurify removes CDATA sections, which is where exported files keep their
  // style rules, so each one becomes the text node it stands for.
  const walker = parsed.createTreeWalker(parsed, NodeFilter.SHOW_CDATA_SECTION);
  const sections: Node[] = [];
  while (walker.nextNode()) sections.push(walker.currentNode);
  for (const section of sections) {
    section.parentNode?.replaceChild(
      parsed.createTextNode(section.nodeValue ?? ''),
      section,
    );
  }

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
    const sanitized = DOMPurify.sanitize(parsed.documentElement, {
      USE_PROFILES: { svg: true, svgFilters: true },
      ADD_TAGS: ['use'],
      // Keeps ids that match DOM property names ("blur", "title"), which
      // DOMPurify drops by default. The result must stay an image source and
      // not be inserted into the page.
      SANITIZE_DOM: false,
      RETURN_DOM_FRAGMENT: true,
    });
    const root = sanitized?.querySelector('svg');
    return root ? new XMLSerializer().serializeToString(root) : '';
  } finally {
    DOMPurify.removeHook('afterSanitizeAttributes');
  }
};
