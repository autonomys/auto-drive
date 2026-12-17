// @ts-check
/* eslint-env node */

/** @param {string} name */
const keyword = (name) => `'${name}'`;

/** @param {Record<string, string[]>} directives */
const serialize = (directives) =>
  Object.entries(directives)
    .map(([name, sources]) => [name, ...sources].join(' '))
    .join('; ');

/**
 * Defence in depth for the app's own pages. The enforced policy holds only
 * directives that cannot affect rendering.
 *
 * @returns {{ key: string, value: string }[]}
 */
const securityHeaders = () => {
  const enforced = {
    'frame-ancestors': [keyword('none')],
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

  return [{ key: 'Content-Security-Policy', value: serialize(enforced) }];
};

module.exports = securityHeaders;
