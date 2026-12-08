import { corsOrigin } from '../src/utils/misc.js'

describe('corsOrigin', () => {
  it('leaves CORS off without a value', () => {
    expect(corsOrigin(undefined)).toBeUndefined()
    expect(corsOrigin(' , ')).toBeUndefined()
  })

  it('keeps a single origin as it is', () => {
    expect(corsOrigin('*')).toBe('*')
    expect(corsOrigin(' https://a.example ')).toBe('https://a.example')
  })

  it('lists several origins', () => {
    expect(corsOrigin('https://a.example, https://b.example,')).toEqual([
      'https://a.example',
      'https://b.example',
    ])
  })

  it('writes origins as a browser sends them', () => {
    expect(corsOrigin('https://A.example/')).toBe('https://a.example')
    expect(corsOrigin('https://A.example/, https://b.example//')).toEqual([
      'https://a.example',
      'https://b.example',
    ])
  })

  it('allows every origin when the list has *', () => {
    expect(corsOrigin('https://a.example, *')).toBe('*')
  })
})
