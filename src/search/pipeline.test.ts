import { runExternalSearch, computeQueryHash, type PipelineResult } from './pipeline'
import type { SearchTarget, ParseResult } from './searchTarget'
import type { ExtractedCar } from './types'

jest.mock('./searchTarget', () => ({ parseSearchTarget: jest.fn() }))
jest.mock('./tavily', () => ({ searchListings: jest.fn() }))
jest.mock('./carstat', () => ({ searchCarstat: jest.fn() }))
jest.mock('./extract', () => ({ fetchPage: jest.fn(), extractCar: jest.fn() }))
jest.mock('../translate/deepseek', () => ({ translateCar: jest.fn() }))
jest.mock('../translate/glossaryClient', () => ({ fetchGlossary: jest.fn() }))
jest.mock('../backend/persistClient', () => ({
  getCache: jest.fn(),
  putCache: jest.fn(),
  persistCars: jest.fn(),
}))

import { parseSearchTarget } from './searchTarget'
import { searchListings } from './tavily'
import { searchCarstat } from './carstat'
import { fetchPage, extractCar } from './extract'
import { translateCar } from '../translate/deepseek'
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
  externalCode: 'guazi:1',
  source: 'guazi',
  sourceUrl: 'https://en.guazi.com/car/1',
  make: 'Toyota',
  model: 'Wildlander',
  modelYear: 2022,
  price: 150000,
  ...over,
})

const messages = [{ role: 'user' as const, content: 'find me a Toyota Wildlander 2022' }]

beforeEach(() => {
  jest.clearAllMocks()
  mocked(getCache).mockResolvedValue(null)
  mocked(putCache).mockResolvedValue(undefined)
  mocked(persistCars).mockResolvedValue(1)
  mocked(fetchPage).mockResolvedValue('<html>listing</html>')
  mocked(translateCar).mockResolvedValue({})
  mocked(fetchGlossary).mockResolvedValue({})
})

describe('computeQueryHash', () => {
  it('is stable for the same target and differs by locale', () => {
    expect(computeQueryHash(target())).toBe(computeQueryHash(target()))
    expect(computeQueryHash(target({ locale: 'en' }))).not.toBe(computeQueryHash(target({ locale: 'ru' })))
  })
})

describe('runExternalSearch', () => {
  it('returns need_more_info without searching when not ready', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult({ ready: false, missingSlots: ['model'] }))
    const res = await runExternalSearch(messages, 'en')
    expect(res.status).toBe('need_more_info')
    expect(res.missingSlots).toEqual(['model'])
    expect(searchListings).not.toHaveBeenCalled()
  })

  it('serves a cache hit without running the live pipeline', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult())
    mocked(getCache).mockResolvedValue({
      queryHash: 'h', locale: 'en', cars: [
        { car: { externalCode: 'guazi:9', source: 'guazi', sourceUrl: 'u', name: 'Cached', images: '["a","b"]' }, score: 88, bucket: 'exact' },
      ],
    })
    const res = await runExternalSearch(messages, 'en')
    expect(res.fromCache).toBe(true)
    expect(res.cars).toHaveLength(1)
    expect(res.cars[0].name).toBe('Cached')
    expect(res.cars[0].images).toEqual(['a', 'b'])
    expect(searchListings).not.toHaveBeenCalled()
  })

  it('runs the full pipeline on a cache miss and ranks by score', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult({ target: target({ year: 2022 }) }))
    mocked(searchListings).mockResolvedValue([
      { url: 'https://en.guazi.com/car/1', title: 't1', snippet: '', source: 'guazi' },
      { url: 'https://en.guazi.com/car/2', title: 't2', snippet: '', source: 'guazi' },
    ])
    mocked(extractCar)
      .mockResolvedValueOnce(extracted({ externalCode: 'guazi:1', modelYear: 2019 })) // year mismatch → lower
      .mockResolvedValueOnce(extracted({ externalCode: 'guazi:2', modelYear: 2022 })) // year match → higher
    mocked(translateCar).mockResolvedValue({ en: { name: 'Toyota Wildlander 2022' } })

    const res = await runExternalSearch(messages, 'en')
    expect(res.status).toBe('ok')
    expect(res.fromCache).toBe(false)
    expect(res.cars.map((c) => c.externalCode)).toEqual(['guazi:2', 'guazi:1'])
    expect(res.cars[0].score).toBeGreaterThan(res.cars[1].score)
    expect(res.cars[0].name).toBe('Toyota Wildlander 2022') // localized
    expect(persistCars).toHaveBeenCalledTimes(1)
    expect(putCache).toHaveBeenCalledTimes(1)
  })

  it('dedupes cars by external code', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult())
    mocked(searchListings).mockResolvedValue([
      { url: 'https://en.guazi.com/car/1', title: 't', snippet: '', source: 'guazi' },
      { url: 'https://en.guazi.com/car/1b', title: 't', snippet: '', source: 'guazi' },
    ])
    mocked(extractCar)
      .mockResolvedValueOnce(extracted({ externalCode: 'guazi:1' }))
      .mockResolvedValueOnce(extracted({ externalCode: 'guazi:1' }))
    const res = await runExternalSearch(messages, 'en')
    expect(res.cars).toHaveLength(1)
  })

  it('drops off-brand cars that fail the make/model gate, keeping on-brand ones', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult())
    mocked(searchListings).mockResolvedValue([
      { url: 'https://en.guazi.com/car/1', title: 't1', snippet: '', source: 'guazi' },
      { url: 'https://en.guazi.com/car/2', title: 't2', snippet: '', source: 'guazi' },
    ])
    mocked(extractCar)
      .mockResolvedValueOnce(
        extracted({ externalCode: 'guazi:1', make: 'Mercedes-Benz', model: 'GLC', name: 'Mercedes-Benz GLC 2022' })
      ) // off-brand → gate fails → dropped
      .mockResolvedValueOnce(extracted({ externalCode: 'guazi:2' })) // on-brand → kept
    const res = await runExternalSearch(messages, 'en')
    expect(res.status).toBe('ok')
    expect(res.cars).toHaveLength(1)
    expect(res.cars[0].externalCode).toBe('guazi:2')
  })

  it('returns no_results when every car fails the make/model gate', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult())
    mocked(searchListings).mockResolvedValue([
      { url: 'https://en.guazi.com/car/1', title: 't', snippet: '', source: 'guazi' },
    ])
    mocked(extractCar).mockResolvedValueOnce(
      extracted({ externalCode: 'guazi:1', make: 'Mercedes-Benz', model: 'GLC', name: 'Mercedes-Benz GLC' })
    )
    const res = await runExternalSearch(messages, 'en')
    expect(res.status).toBe('no_results')
    expect(res.cars).toHaveLength(0)
    expect(persistCars).not.toHaveBeenCalled()
  })

  it('returns no_results when search yields nothing', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult())
    mocked(searchListings).mockResolvedValue([])
    const res = await runExternalSearch(messages, 'en')
    expect(res.status).toBe('no_results')
    expect(res.cars).toHaveLength(0)
  })

  it('skips listings that fail to fetch/extract but keeps the rest', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult())
    mocked(searchListings).mockResolvedValue([
      { url: 'https://en.guazi.com/car/1', title: 't', snippet: '', source: 'guazi' },
      { url: 'https://en.guazi.com/car/2', title: 't', snippet: '', source: 'guazi' },
    ])
    mocked(fetchPage).mockRejectedValueOnce(new Error('blocked')) // first page fails
    mocked(extractCar).mockResolvedValueOnce(extracted({ externalCode: 'guazi:2' }))
    const res = await runExternalSearch(messages, 'en')
    expect(res.cars).toHaveLength(1)
    expect(res.cars[0].externalCode).toBe('guazi:2')
  })

  it('still returns results when persistence fails', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult())
    mocked(searchListings).mockResolvedValue([
      { url: 'https://en.guazi.com/car/1', title: 't', snippet: '', source: 'guazi' },
    ])
    mocked(extractCar).mockResolvedValueOnce(extracted())
    mocked(persistCars).mockRejectedValue(new Error('backend down'))
    const res: PipelineResult = await runExternalSearch(messages, 'en')
    expect(res.status).toBe('ok')
    expect(res.cars).toHaveLength(1)
  })

  it('bypasses the cache read when skipCache is set', async () => {
    mocked(parseSearchTarget).mockResolvedValue(parseResult())
    mocked(searchListings).mockResolvedValue([
      { url: 'https://en.guazi.com/car/1', title: 't', snippet: '', source: 'guazi' },
    ])
    mocked(extractCar).mockResolvedValueOnce(extracted())
    await runExternalSearch(messages, 'en', { skipCache: true })
    expect(getCache).not.toHaveBeenCalled()
  })

  describe('carstat primary path', () => {
    const ORIGINAL_KEY = process.env.CARSTAT_API_KEY
    beforeEach(() => {
      process.env.CARSTAT_API_KEY = 'test-carstat-key'
    })
    afterEach(() => {
      if (ORIGINAL_KEY === undefined) delete process.env.CARSTAT_API_KEY
      else process.env.CARSTAT_API_KEY = ORIGINAL_KEY
    })

    it('serves carstat results without calling Tavily / extract / translate', async () => {
      mocked(parseSearchTarget).mockResolvedValue(parseResult())
      mocked(searchCarstat).mockResolvedValue([
        extracted({ externalCode: 'dongchedi:100', source: 'dongchedi', name: 'BMW X5 2022', sourceUrl: 'https://dongchedi.com/usedcar/100' }),
      ])
      const res = await runExternalSearch(messages, 'en')
      expect(res.status).toBe('ok')
      expect(res.cars).toHaveLength(1)
      expect(res.cars[0].externalCode).toBe('dongchedi:100')
      expect(res.cars[0].name).toBe('BMW X5 2022') // uses carstat's pre-localized title
      expect(searchListings).not.toHaveBeenCalled()
      expect(fetchPage).not.toHaveBeenCalled()
      expect(extractCar).not.toHaveBeenCalled()
      expect(translateCar).not.toHaveBeenCalled()
      expect(fetchGlossary).not.toHaveBeenCalled()
    })

    it('falls back to Tavily+extract when carstat throws', async () => {
      mocked(parseSearchTarget).mockResolvedValue(parseResult())
      mocked(searchCarstat).mockRejectedValue(new Error('carstat down'))
      mocked(searchListings).mockResolvedValue([
        { url: 'https://en.guazi.com/car/1', title: 't', snippet: '', source: 'guazi' },
      ])
      mocked(extractCar).mockResolvedValueOnce(extracted())
      const res = await runExternalSearch(messages, 'en')
      expect(res.status).toBe('ok')
      expect(res.cars).toHaveLength(1)
      expect(searchListings).toHaveBeenCalled()
      expect(translateCar).toHaveBeenCalled() // Tavily path DOES translate
    })

    it('falls back to Tavily when carstat returns an empty result set', async () => {
      mocked(parseSearchTarget).mockResolvedValue(parseResult())
      mocked(searchCarstat).mockResolvedValue([])
      mocked(searchListings).mockResolvedValue([
        { url: 'https://en.guazi.com/car/1', title: 't', snippet: '', source: 'guazi' },
      ])
      mocked(extractCar).mockResolvedValueOnce(extracted())
      const res = await runExternalSearch(messages, 'en')
      expect(res.status).toBe('ok')
      expect(searchListings).toHaveBeenCalled()
    })

    it('skips carstat entirely when CARSTAT_API_KEY is unset', async () => {
      delete process.env.CARSTAT_API_KEY
      mocked(parseSearchTarget).mockResolvedValue(parseResult())
      mocked(searchListings).mockResolvedValue([
        { url: 'https://en.guazi.com/car/1', title: 't', snippet: '', source: 'guazi' },
      ])
      mocked(extractCar).mockResolvedValueOnce(extracted())
      await runExternalSearch(messages, 'en')
      expect(searchCarstat).not.toHaveBeenCalled()
      expect(searchListings).toHaveBeenCalled()
    })
  })
})
