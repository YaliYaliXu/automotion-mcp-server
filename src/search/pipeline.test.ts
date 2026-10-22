import { runExternalSearch, runWebSearch, runLocalSearch, computeQueryHash, type PipelineResult } from './pipeline'
import type { SearchTarget, ParseResult } from './searchTarget'
import type { ExtractedCar } from './types'
import type { MirrorCar } from '../db/carstatMirror'
import type { ListingHit } from './tavily'

jest.mock('./searchTarget', () => ({ parseSearchTarget: jest.fn() }))
jest.mock('./tavily', () => ({ searchListings: jest.fn() }))
jest.mock('./carstat', () => ({ searchCarstat: jest.fn() }))
jest.mock('./listingExtract', () => ({ extractListings: jest.fn() }))
jest.mock('../db/carstatMirror', () => ({ searchMirror: jest.fn() }))
jest.mock('../db/carQueries', () => ({ EXCHANGE_RATE: 7 }))
jest.mock('../translate/deepseek', () => ({ translateCarsBatch: jest.fn() }))
jest.mock('../translate/glossaryClient', () => ({ fetchGlossary: jest.fn() }))
jest.mock('../backend/persistClient', () => ({
  getCache: jest.fn(),
  putCache: jest.fn(),
  persistCars: jest.fn(),
}))

import { parseSearchTarget } from './searchTarget'
import { searchListings } from './tavily'
import { searchCarstat } from './carstat'
import { extractListings } from './listingExtract'
import { searchMirror } from '../db/carstatMirror'
import { translateCarsBatch } from '../translate/deepseek'
import { fetchGlossary } from '../translate/glossaryClient'
import { getCache, putCache, persistCars } from '../backend/persistClient'

const mocked = <T extends (...a: never[]) => unknown>(fn: T) => fn as unknown as jest.Mock

const target = (over: Partial<SearchTarget> = {}): SearchTarget => ({
  make: 'Toyota', model: 'Wildlander', locale: 'en', ...over,
})

const parseResult = (over: Partial<ParseResult> = {}): ParseResult => ({
  target: target(),
  missingSlots: [],
  ready: true,
  anyPreference: false,
  ...over,
})

const extracted = (over: Partial<ExtractedCar> = {}): ExtractedCar => ({
  externalCode: 'iautos:1',
  source: 'iautos',
  sourceUrl: 'https://www.iautos.cn/usedcar-1.html',
  make: 'Toyota',
  model: 'Wildlander',
  modelYear: 2022,
  price: 150000,
  ...over,
})

const mirrorCar = (over: Partial<MirrorCar> = {}): MirrorCar => ({
  externalCode: 'carstat:a',
  carCode: 'CS-a',
  source: 'dongchedi',
  sourceUrl: 'https://www.dongchedi.com/usedcar/1',
  make: 'Toyota',
  model: 'Wildlander',
  modelYear: 2022,
  price: 150000,
  ...over,
})

const hit = (url = 'https://m.iautos.cn/hangzhou/all-weilanda'): ListingHit => ({
  url, title: '丰田威兰达二手车', snippet: '', source: 'iautos', rawContent: '...',
})

const messages = [{ role: 'user' as const, content: 'find me a Toyota Wildlander 2022' }]

beforeEach(() => {
  jest.clearAllMocks()
  mocked(searchMirror).mockResolvedValue([])
  mocked(searchCarstat).mockResolvedValue([])
  mocked(getCache).mockResolvedValue(null)
  mocked(putCache).mockResolvedValue(undefined)
  mocked(persistCars).mockResolvedValue(1)
  mocked(fetchGlossary).mockResolvedValue({})
  mocked(translateCarsBatch).mockImplementation(async (cars: ExtractedCar[]) => cars.map(() => undefined))
})

describe('computeQueryHash', () => {
  it('is stable for the same target and differs by locale and tier', () => {
    expect(computeQueryHash(target())).toBe(computeQueryHash(target()))
    expect(computeQueryHash(target({ locale: 'en' }))).not.toBe(computeQueryHash(target({ locale: 'ru' })))
    expect(computeQueryHash(target(), 'web')).not.toBe(computeQueryHash(target(), 'local'))
  })
})

describe('runExternalSearch (tier 1)', () => {
  const ORIGINAL_KEY = process.env.CARSTAT_API_KEY
  beforeEach(() => {
    process.env.CARSTAT_API_KEY = 'test-carstat-key'
  })
  afterEach(() => {
    if (ORIGINAL_KEY === undefined) delete process.env.CARSTAT_API_KEY
    else process.env.CARSTAT_API_KEY = ORIGINAL_KEY
  })

  it('returns need_more_info without searching when not ready', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult({ ready: false, missingSlots: ['model'] }))
    const res = await runExternalSearch(messages, 'en')
    expect(res.status).toBe('need_more_info')
    expect(res.missingSlots).toEqual(['model'])
    expect(searchMirror).not.toHaveBeenCalled()
  })

  it('serves the local mirror first, ranked by score, without calling carstat or the web', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult({ target: target({ year: 2022 }) }))
    mocked(searchMirror).mockResolvedValue([
      mirrorCar({ externalCode: 'carstat:old', carCode: 'CS-old', modelYear: 2019 }),
      mirrorCar({ externalCode: 'carstat:new', carCode: 'CS-new', modelYear: 2022 }),
    ])
    const res: PipelineResult = await runExternalSearch(messages, 'en')
    expect(res.status).toBe('ok')
    expect(res.cars.map((c) => c.externalCode)).toEqual(['carstat:new', 'carstat:old'])
    expect(res.cars[0]).toMatchObject({ tier: 'local', carCode: 'CS-new', bucket: 'exact' })
    expect(searchCarstat).not.toHaveBeenCalled()
    expect(searchListings).not.toHaveBeenCalled()
    expect(persistCars).not.toHaveBeenCalled()
  })

  it('does not string-gate mirror cars (the SQL already matched brand/model by id)', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult({ target: target({ make: '丰田', model: '威兰达' }) }))
    mocked(searchMirror).mockResolvedValue([mirrorCar({ make: 'Toyota', model: 'Wildlander' })])
    const res = await runExternalSearch(messages, 'zh')
    expect(res.cars).toHaveLength(1)
  })

  it('falls back to live carstat (gated) when the brand is not in the mirror', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult())
    mocked(searchMirror).mockResolvedValue(null)
    mocked(searchCarstat).mockResolvedValue([
      extracted({ externalCode: 'dongchedi:1', make: 'Mercedes-Benz', model: 'GLC', name: 'Mercedes-Benz GLC' }),
      extracted({ externalCode: 'dongchedi:2', source: 'dongchedi' }),
    ])
    const res = await runExternalSearch(messages, 'en')
    expect(res.status).toBe('ok')
    expect(res.cars.map((c) => c.externalCode)).toEqual(['dongchedi:2'])
    expect(res.cars[0].tier).toBe('local')
  })

  it('falls back to live carstat when the mirror query throws', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult())
    mocked(searchMirror).mockRejectedValue(new Error('db down'))
    mocked(searchCarstat).mockResolvedValue([extracted({ externalCode: 'dongchedi:2' })])
    const res = await runExternalSearch(messages, 'en')
    expect(res.cars).toHaveLength(1)
  })

  it('returns no_results when the mirror is empty and carstat is unconfigured', async () => {
    delete process.env.CARSTAT_API_KEY
    mocked(parseSearchTarget).mockResolvedValue(parseResult())
    const res = await runExternalSearch(messages, 'en')
    expect(res.status).toBe('no_results')
    expect(searchCarstat).not.toHaveBeenCalled()
  })

  it('returns no_results when live carstat throws', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult())
    mocked(searchCarstat).mockRejectedValue(new Error('carstat down'))
    const res = await runExternalSearch(messages, 'en')
    expect(res.status).toBe('no_results')
  })
})

describe('runLocalSearch', () => {
  it('caps the mirror query with AI_LOCAL_RESULT_LIMIT', async () => {
    process.env.AI_LOCAL_RESULT_LIMIT = '50'
    try {
      await runLocalSearch(target())
      expect(searchMirror).toHaveBeenCalledWith(expect.anything(), 50)
    } finally {
      delete process.env.AI_LOCAL_RESULT_LIMIT
    }
  })
})

describe('runWebSearch (tier 2)', () => {
  const ORIGINAL = process.env.TAVILY_API_KEY
  beforeEach(() => {
    process.env.TAVILY_API_KEY = 'tvly-test'
    mocked(searchListings).mockResolvedValue([hit()])
  })
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = ORIGINAL
  })

  it('does nothing when Tavily is not configured', async () => {
    delete process.env.TAVILY_API_KEY
    const res = await runWebSearch(target())
    expect(res.status).toBe('no_results')
    expect(searchListings).not.toHaveBeenCalled()
  })

  it('serves a cache hit without searching', async () => {
    mocked(getCache).mockResolvedValue({
      queryHash: 'h', locale: 'en', cars: [
        { car: { externalCode: 'iautos:9', source: 'iautos', sourceUrl: 'u', name: 'Cached', images: '["a","b"]' }, score: 88, bucket: 'exact' },
      ],
    })
    const res = await runWebSearch(target())
    expect(res.fromCache).toBe(true)
    expect(res.cars[0]).toMatchObject({ name: 'Cached', tier: 'web', images: ['a', 'b'] })
    expect(searchListings).not.toHaveBeenCalled()
  })

  it('asks Tavily for page content, extracts, gates, ranks, persists and caches', async () => {
    mocked(extractListings).mockResolvedValue([
      extracted({ externalCode: 'iautos:1', modelYear: 2019 }),
      extracted({ externalCode: 'iautos:2', modelYear: 2022 }),
      extracted({ externalCode: 'iautos:3', make: 'Honda', model: 'CR-V', name: 'Honda CR-V' }),
    ])
    const res = await runWebSearch(target({ year: 2022 }))
    expect(searchListings).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ includeRawContent: true }))
    expect(res.status).toBe('ok')
    expect(res.cars.map((c) => c.externalCode)).toEqual(['iautos:2', 'iautos:1'])
    expect(res.cars.every((c) => c.tier === 'web')).toBe(true)
    expect(persistCars).toHaveBeenCalledTimes(1)
    expect(putCache).toHaveBeenCalledWith(expect.objectContaining({ queryHash: computeQueryHash(target({ year: 2022 }), 'web') }))
  })

  it('dedupes the same car found on several pages', async () => {
    mocked(searchListings).mockResolvedValue([hit('https://a.iautos.cn/x'), hit('https://b.iautos.cn/y')])
    mocked(extractListings).mockResolvedValue([extracted({ externalCode: 'iautos:1' })])
    const res = await runWebSearch(target())
    expect(res.cars).toHaveLength(1)
  })

  it("drops cars over the user's price / mileage limits, keeping ones that don't state them", async () => {
    mocked(extractListings).mockResolvedValue([
      extracted({ externalCode: 'iautos:cheap', price: 70000 }), // $10k
      extracted({ externalCode: 'iautos:pricey', price: 210000 }), // $30k
      extracted({ externalCode: 'iautos:far', price: 70000, mileage: 200000 }),
      extracted({ externalCode: 'iautos:unpriced', price: null }),
    ])
    const res = await runWebSearch(target({ priceMax: 20000, mileageMax: 100000 }))
    expect(res.cars.map((c) => c.externalCode).sort()).toEqual(['iautos:cheap', 'iautos:unpriced'])
  })

  it('batch-translates for non-Chinese locales and skips translation for zh', async () => {
    mocked(extractListings).mockResolvedValue([extracted({ name: '丰田 威兰达 2022款' })])
    mocked(translateCarsBatch).mockResolvedValue([{ name: 'Toyota Wildlander 2022' }])
    const en = await runWebSearch(target())
    expect(en.cars[0].name).toBe('Toyota Wildlander 2022')
    expect(translateCarsBatch).toHaveBeenCalledTimes(1)

    mocked(translateCarsBatch).mockClear()
    const zh = await runWebSearch(target({ locale: 'zh' }))
    expect(zh.cars[0].name).toBe('丰田 威兰达 2022款')
    expect(translateCarsBatch).not.toHaveBeenCalled()
  })

  it('survives a failing page, Tavily outage, and persistence failure', async () => {
    mocked(searchListings).mockResolvedValue([hit('https://a.iautos.cn/x'), hit('https://b.iautos.cn/y')])
    mocked(extractListings)
      .mockRejectedValueOnce(new Error('LLM timeout'))
      .mockResolvedValueOnce([extracted()])
    mocked(persistCars).mockRejectedValue(new Error('backend down'))
    const res = await runWebSearch(target())
    expect(res.cars).toHaveLength(1)

    mocked(searchListings).mockRejectedValue(new Error('tavily down'))
    expect((await runWebSearch(target())).status).toBe('no_results')
  })

  it('bypasses the cache read when skipCache is set', async () => {
    mocked(extractListings).mockResolvedValue([extracted()])
    await runWebSearch(target(), { skipCache: true })
    expect(getCache).not.toHaveBeenCalled()
  })
})
