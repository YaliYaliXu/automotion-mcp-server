import {
  buildQuery,
  searchListings,
  isListingUrl,
  isChineseListing,
  TavilyNotConfiguredError,
  SEARCH_DOMAINS,
} from './tavily'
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

  it('prefers the Chinese make/model and drops the English bias when resolved', () => {
    const q = buildQuery(target({ make: 'BMW', model: 'X5', makeZh: '宝马', modelZh: 'X5' }))
    expect(q).toContain('宝马')
    expect(q).toContain('X5')
    expect(q).toContain('二手车')
    expect(q).not.toContain('BMW') // English make replaced by Chinese
    expect(q).not.toContain('used car') // stay Chinese so Tavily ranks CN sites
  })

  it('falls back to English make/model with the bilingual bias when unresolved', () => {
    const q = buildQuery(target({ make: 'BMW', model: 'X5' }))
    expect(q).toContain('BMW')
    expect(q).toContain('used car')
    expect(q).toContain('二手车')
  })
})

describe('isListingUrl', () => {
  it('accepts real car-detail pages', () => {
    expect(isListingUrl('https://en.guazi.com/car/123')).toBe(true)
    expect(isListingUrl('https://www.dongchedi.com/usedcar/456')).toBe(true)
    expect(isListingUrl('https://www.che168.com/dealer/12/345678.html')).toBe(true)
    expect(isListingUrl('https://pcm.che168.com/cardetail/index?infoid=52341987')).toBe(true)
  })

  it('rejects forum / UGC / editorial / profile pages', () => {
    expect(isListingUrl('https://www.dongchedi.com/tag/ugc/11215344')).toBe(false)
    expect(isListingUrl('https://www.dongchedi.com/tag/pgc/12580117')).toBe(false)
    expect(isListingUrl('https://www.dongchedi.com/article/7398')).toBe(false)
    expect(isListingUrl('https://www.dongchedi.com/video/7398')).toBe(false)
    expect(isListingUrl('https://www.dongchedi.com/community/abc')).toBe(false)
    expect(isListingUrl('https://www.dongchedi.com/user/582085244116201')).toBe(false)
  })

  it('rejects site homepages / section roots', () => {
    expect(isListingUrl('https://www.guazi.com')).toBe(false)
    expect(isListingUrl('https://www.guazi.com/')).toBe(false)
  })

  it('rejects search / filter result pages', () => {
    expect(isListingUrl('https://en.guazi.com/buy?brandId=1198&price=0,2000&page=1')).toBe(false)
    expect(isListingUrl('https://www.che168.com/china/a0_0msdgscncgpi1ltocsp1exx0/?seriesId=5')).toBe(false)
  })

  it('rejects malformed URLs', () => {
    expect(isListingUrl('not a url')).toBe(false)
  })
})

describe('isChineseListing', () => {
  it('accepts Chinese marketplace hosts', () => {
    expect(isChineseListing('https://www.guazi.com/bj/12345x.htm')).toBe(true)
    expect(isChineseListing('https://www.dongchedi.com/usedcar/456')).toBe(true)
    expect(isChineseListing('https://pcm.che168.com/cardetail/index?infoid=52341987')).toBe(true)
  })

  it('rejects English / export mirror hosts and paths', () => {
    expect(isChineseListing('https://en.guazi.com/car/123')).toBe(false)
    expect(isChineseListing('https://global.che168.com/detail/52341987')).toBe(false)
    expect(isChineseListing('https://www.che168.com/en/detail/52341987')).toBe(false)
  })

  it('rejects malformed URLs', () => {
    expect(isChineseListing('not a url')).toBe(false)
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
        { url: 'https://www.che168.com/dealer/12/345678.html', title: 'Toyota Wildlander', content: 'snippet a' },
        { url: 'https://www.dongchedi.com/usedcar/456', title: 'Toyota Wildlander 2022', content: 'snippet b' },
      ],
    }))
    const hits = await searchListings(target())
    expect(hits).toHaveLength(2)
    expect(hits[0]).toMatchObject({ url: 'https://www.che168.com/dealer/12/345678.html', source: 'che168', snippet: 'snippet a' })
    expect(hits[1].source).toBe('dongchedi')
  })

  it('drops blocked-domain results (e.g. guazi.com)', async () => {
    fetchSpy.mockResolvedValueOnce(okResponse({
      results: [
        { url: 'https://www.guazi.com/bj/12345x.htm', title: 'guazi listing', content: 'x' },
        { url: 'https://www.dongchedi.com/usedcar/456', title: 'Toyota Wildlander', content: 'ok' },
      ],
    }))
    const hits = await searchListings(target())
    expect(hits).toHaveLength(1)
    expect(hits[0].url).toBe('https://www.dongchedi.com/usedcar/456')
  })

  it('drops forum and search-result URLs, keeping detail pages', async () => {
    fetchSpy.mockResolvedValueOnce(okResponse({
      results: [
        { url: 'https://www.dongchedi.com/tag/ugc/11215344', title: 'forum thread', content: '' },
        { url: 'https://en.guazi.com/buy?brandId=1198&price=0,2000', title: 'search page', content: '' },
        { url: 'https://www.dongchedi.com/usedcar/456', title: 'Toyota Wildlander', content: 'ok' },
      ],
    }))
    const hits = await searchListings(target())
    expect(hits).toHaveLength(1)
    expect(hits[0].url).toBe('https://www.dongchedi.com/usedcar/456')
  })

  it('drops results without a URL', async () => {
    fetchSpy.mockResolvedValueOnce(okResponse({
      results: [{ title: 'no url', content: 'x' }, { url: 'https://www.dongchedi.com/usedcar/9x' }],
    }))
    const hits = await searchListings(target())
    expect(hits).toHaveLength(1)
    expect(hits[0].url).toBe('https://www.dongchedi.com/usedcar/9x')
  })

  it('throws on a non-OK response', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 429, statusText: 'Too Many Requests' } as Response)
    await expect(searchListings(target())).rejects.toThrow('Tavily search failed: 429')
  })
})
