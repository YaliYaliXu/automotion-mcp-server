import {
  buildCarstatQuery,
  mapCarstatCar,
  searchCarstat,
  CarstatNotConfiguredError,
} from './carstat'
import type { SearchTarget } from './searchTarget'

const target = (over: Partial<SearchTarget> = {}): SearchTarget => ({
  make: 'BMW', model: 'X5', locale: 'en', ...over,
})

/** Minimal carstat car with one live dongchedi listing, enough to survive filtering. */
const dcListing = (over: Partial<Record<string, unknown>> = {}) => ({
  external: {
    id: '23576189',
    domain: { id: 32, name: 'dongchedi.com' },
    url: 'https://dongchedi.com/usedcar/23576189',
  },
  archived: false,
  title: { en: 'BMW X5 2022', zh: '宝马X5 2022款' },
  odometer: 32000,
  price: { price: 450000, currency: { name: 'cny' } },
  images: [
    { downloaded: 'https://img2.carstat.dev/32/23576189/0.webp' },
    { downloaded: 'https://img2.carstat.dev/32/23576189/1.webp' },
  ],
  last_seen_at: '2026-07-01T00:00:00Z',
  ...over,
})

const car = (over: Partial<Record<string, unknown>> = {}) => ({
  id: 'car-abc',
  year: 2022,
  brand: { id: 16, name: 'BMW' },
  model: { id: 94, name: 'X5' },
  engine_volume: 2000,
  transmission: { name: 'automatic' },
  fuel: { name: 'gasoline' },
  drive_wheels: { name: 'all' },
  badge: 'X5 xDrive40i',
  listings: [dcListing()],
  ...over,
})

describe('buildCarstatQuery', () => {
  it('joins English make and model', () => {
    expect(buildCarstatQuery(target())).toBe('BMW X5')
  })

  it('falls back to Chinese make/model when English is absent', () => {
    expect(buildCarstatQuery({ makeZh: '宝马', modelZh: 'X5', locale: 'en' })).toBe('宝马 X5')
  })

  it('prefers English over Chinese when both are present (carstat search is English-strong)', () => {
    expect(buildCarstatQuery(target({ makeZh: '宝马', modelZh: 'X5' }))).toBe('BMW X5')
  })

  it('handles missing model gracefully', () => {
    expect(buildCarstatQuery({ make: 'Toyota', locale: 'en' })).toBe('Toyota')
  })
})

describe('mapCarstatCar', () => {
  it('maps a live dongchedi listing to ExtractedCar', () => {
    const mapped = mapCarstatCar(car(), 'en')
    expect(mapped).toMatchObject({
      externalCode: 'dongchedi:23576189',
      source: 'dongchedi',
      sourceUrl: 'https://dongchedi.com/usedcar/23576189',
      make: 'BMW',
      model: 'X5',
      name: 'BMW X5 2022',
      price: 450000,
      mileage: 32000,
      modelYear: 2022,
      displacement: 2,
      transmission: 'AT',
      powertrain: 'gasoline',
      drivetrain: 'AWD',
      trim: 'X5 xDrive40i',
    })
    expect(mapped?.images).toHaveLength(2)
    expect(mapped?.coverImage).toBe('https://img2.carstat.dev/32/23576189/0.webp')
  })

  it('picks the localized title for the requested locale', () => {
    const mapped = mapCarstatCar(car(), 'zh')
    expect(mapped?.name).toBe('宝马X5 2022款')
  })

  it('normalizes m.che168.com to "che168" as the source label', () => {
    const c = car({
      listings: [
        dcListing({
          external: {
            id: '57647621',
            domain: { id: 53329, name: 'm.che168.com' },
            url: 'https://m.che168.com/cardetail/index?infoid=57647621',
          },
        }),
      ],
    })
    const mapped = mapCarstatCar(c, 'en')
    expect(mapped?.source).toBe('che168')
    expect(mapped?.externalCode).toBe('che168:57647621')
  })

  it('picks the newest live listing when a car has multiple', () => {
    const older = dcListing({
      external: { id: 'old', domain: { name: 'dongchedi.com' }, url: 'https://dongchedi.com/usedcar/old' },
      last_seen_at: '2026-01-01T00:00:00Z',
    })
    const newer = dcListing({
      external: { id: 'new', domain: { name: 'dongchedi.com' }, url: 'https://dongchedi.com/usedcar/new' },
      last_seen_at: '2026-07-01T00:00:00Z',
    })
    const mapped = mapCarstatCar(car({ listings: [older, newer] }), 'en')
    expect(mapped?.sourceUrl).toBe('https://dongchedi.com/usedcar/new')
  })

  it('drops archived listings; returns null when nothing is live', () => {
    const mapped = mapCarstatCar(car({ listings: [dcListing({ archived: true })] }), 'en')
    expect(mapped).toBeNull()
  })

  it('drops guazi listings even when live (blocklist)', () => {
    const mapped = mapCarstatCar(
      car({
        listings: [
          dcListing({
            external: { id: '9x', domain: { name: 'www.guazi.com' }, url: 'https://www.guazi.com/bj/9x.htm' },
          }),
        ],
      }),
      'en'
    )
    expect(mapped).toBeNull()
  })

  it('keeps the dongchedi listing when the same car has both a guazi and a dongchedi listing', () => {
    const guazi = dcListing({
      external: { id: 'g1', domain: { name: 'www.guazi.com' }, url: 'https://www.guazi.com/g1' },
      last_seen_at: '2026-08-01T00:00:00Z', // newer than dongchedi, but blocked
    })
    const mapped = mapCarstatCar(car({ listings: [guazi, dcListing()] }), 'en')
    expect(mapped?.source).toBe('dongchedi')
    expect(mapped?.sourceUrl).toBe('https://dongchedi.com/usedcar/23576189')
  })

  it('leaves price null when carstat omits it', () => {
    const mapped = mapCarstatCar(car({ listings: [dcListing({ price: undefined })] }), 'en')
    expect(mapped?.price).toBeNull()
  })

  it('maps unknown transmission/fuel/drivetrain codes to undefined (not the raw string)', () => {
    const c = car({
      transmission: { name: 'mystery_box' },
      fuel: { name: 'unicorn_dust' },
      drive_wheels: { name: 'skyward' },
    })
    const mapped = mapCarstatCar(c, 'en')
    expect(mapped?.transmission).toBeUndefined()
    expect(mapped?.powertrain).toBeUndefined()
    expect(mapped?.drivetrain).toBeUndefined()
  })
})

describe('searchCarstat', () => {
  const ORIGINAL_KEY = process.env.CARSTAT_API_KEY
  let fetchSpy: jest.SpyInstance

  beforeEach(() => {
    process.env.CARSTAT_API_KEY = 'test-key'
    fetchSpy = jest.spyOn(global, 'fetch')
  })
  afterEach(() => {
    fetchSpy.mockRestore()
    if (ORIGINAL_KEY === undefined) delete process.env.CARSTAT_API_KEY
    else process.env.CARSTAT_API_KEY = ORIGINAL_KEY
  })

  const okResponse = (body: unknown) =>
    ({ ok: true, status: 200, statusText: 'OK', json: async () => body } as Response)

  it('throws CarstatNotConfiguredError when the key is missing', async () => {
    delete process.env.CARSTAT_API_KEY
    await expect(searchCarstat(target())).rejects.toBeInstanceOf(CarstatNotConfiguredError)
  })

  it('sends api_key and query as query-string params to the /search endpoint', async () => {
    fetchSpy.mockResolvedValueOnce(okResponse({ data: [] }))
    await searchCarstat(target())
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const url = new URL(fetchSpy.mock.calls[0][0] as string)
    expect(url.origin + url.pathname).toBe('https://api.carstat.dev/search')
    expect(url.searchParams.get('api_key')).toBe('test-key')
    expect(url.searchParams.get('query')).toBe('BMW X5')
  })

  it('returns mapped cars capped at maxResults', async () => {
    fetchSpy.mockResolvedValueOnce(okResponse({ data: [car(), car({ id: 'car-2' }), car({ id: 'car-3' })] }))
    const hits = await searchCarstat(target(), { maxResults: 2 })
    expect(hits).toHaveLength(2)
    expect(hits[0].make).toBe('BMW')
  })

  it('post-filters out cars whose listings are all archived or blocked', async () => {
    fetchSpy.mockResolvedValueOnce(
      okResponse({
        data: [
          car({ id: 'archived-only', listings: [dcListing({ archived: true })] }),
          car({ id: 'guazi-only', listings: [
            dcListing({ external: { id: 'g', domain: { name: 'www.guazi.com' }, url: 'https://www.guazi.com/g' } }),
          ] }),
          car({ id: 'live', listings: [dcListing()] }),
        ],
      })
    )
    const hits = await searchCarstat(target())
    expect(hits).toHaveLength(1)
    expect(hits[0].sourceUrl).toBe('https://dongchedi.com/usedcar/23576189')
  })

  it('throws on a non-OK response', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' } as Response)
    await expect(searchCarstat(target())).rejects.toThrow('carstat search failed: 500')
  })
})
