import securityHeaders from '../../securityHeaders';

const keyword = (name: string) => `'${name}'`;

describe('securityHeaders', () => {
  it('enforces only the directives that cannot change rendering', () => {
    expect(securityHeaders()).toEqual([
      {
        key: 'Content-Security-Policy',
        value: [
          `frame-ancestors ${keyword('none')}`,
          `base-uri ${keyword('none')}`,
          `form-action ${keyword('self')} https://accounts.google.com https://discord.com https://github.com`,
        ].join('; '),
      },
    ]);
  });
});
