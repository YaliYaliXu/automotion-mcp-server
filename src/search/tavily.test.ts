import { buildQuery, searchListings, TavilyNotConfiguredError, SEARCH_DOMAINS } from './tavily'
import type { SearchTarget } from './searchTarget'

const target = (over: Partial<SearchTarget> = {}): SearchTarget => ({
  make: 'Toyota', model: 'Wildlander', locale: 'en', ...over,
})

describe('buildQuery', () => {
  it('includes all specified fields plus a used-car bias', () => {
    const q = buildQuery(target({ year: 2022, displacement: 2.0, transmission: 'CVT', drivetrain: '4WD', trim: 'Luxury Plus' }))
    expect(q).toContain('Toyota')
    expect(q).toContain('Wildlander')
    expect(q).toContain('2022')
    expect(q).toContain('2L')
    expect(q).toContain('CVT')
    expect(q).toContain('4WD')
    expect(q).toContain('Luxury Plus')
    expect(q).toContain('二手车')
  })

  it('omits unspecified fields', () => {
    const q = buildQuery(target())
    expect(q).not.toContain('undefined')
  })
})

describe('searchListings', () => {
  const ORIGINAL_KEY = process.env.TAVILY_API_KEY
  let fetchSpy: jest.SpyInstance

  beforeEach(() => {
    process.env.TAVILY_API_KEY = 'test-key'
    fetchSpy = jest.spyOn(global, 'fetch')
  })
  afterEach(() => {
    fetchSpy.mockRestore()
    if (ORIGINAL_KEY === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = ORIGINAL_KEY
  })

  const okResponse = (body: unknown) =>
    ({ ok: true, status: 200, statusText: 'OK', json: async () => body } as Response)

  it('throws TavilyNotConfiguredError when the key is missing', async () => {
    delete process.env.TAVILY_API_KEY
    await expect(searchListings(target())).rejects.toBeInstanceOf(TavilyNotConfiguredError)
  })

  it('scopes the request to the marketplace domains', async () => {
    fetchSpy.mockResolvedValueOnce(okResponse({ results: [] }))
    await searchListings(target())
    const [, init] = fetchSpy.mock.calls[0]
    const sent = JSON.parse((init as RequestInit).body as string)
    expect(sent.include_domains).toEqual([...SEARCH_DOMAINS])
    expect(sent.query).toContain('Toyota')
  })

  it('maps results and infers the source from the URL host', async () => {
    fetchSpy.mockResolvedValueOnce(okResponse({
      results: [
        { url: 'https://en.guazi.com/car/123', title: 'Toyota Wildlander', content: 'snippet a' },
        { url: 'https://www.dongchedi.com/usedcar/456', title: 'Toyota Wildlander 2022', content: 'snippet b' },
      ],
    }))
    const hits = await searchListings(target())
    expect(hits).toHaveLength(2)
    expect(hits[0]).toMatchObject({ url: 'https://en.guazi.com/car/123', source: 'guazi', snippet: 'snippet a' })
    expect(hits[1].source).toBe('dongchedi')
  })

  it('drops results without a URL', async () => {
    fetchSpy.mockResolvedValueOnce(okResponse({
      results: [{ title: 'no url', content: 'x' }, { url: 'https://en.guazi.com/car/9' }],
    }))
    const hits = await searchListings(target())
    expect(hits).toHaveLength(1)
    expect(hits[0].url).toBe('https://en.guazi.com/car/9')
  })

  it('throws on a non-OK response', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 429, statusText: 'Too Many Requests' } as Response)
    await expect(searchListings(target())).rejects.toThrow('Tavily search failed: 429')
  })
})
