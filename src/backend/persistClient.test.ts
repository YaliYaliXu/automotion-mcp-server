import {
  persistCars,
  putCache,
  getCache,
  BackendError,
  type CarToPersist,
  type CachePutRequest,
} from './persistClient'

const car = (over: Partial<CarToPersist> = {}): CarToPersist => ({
  externalCode: 'guazi:123',
  source: 'guazi',
  sourceUrl: 'https://en.guazi.com/car/123',
  make: 'Toyota',
  model: 'Wildlander',
  transmission: 'cvt',
  drivetrain: '4wd',
  powertrain: 'hybrid',
  trim: '豪华版',
  ...over,
})

const apiOk = <T>(data: T) =>
  ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({ code: 200, message: 'Success', data }),
  } as Response)

describe('persistClient', () => {
  const ORIGINAL_BASE = process.env.BACKEND_BASE_URL
  const ORIGINAL_KEY = process.env.INTERNAL_API_KEY
  let fetchSpy: jest.SpyInstance

  beforeEach(() => {
    process.env.BACKEND_BASE_URL = 'http://backend.test/api'
    process.env.INTERNAL_API_KEY = 'secret-token'
    fetchSpy = jest.spyOn(global, 'fetch')
  })
  afterEach(() => {
    fetchSpy.mockRestore()
    if (ORIGINAL_BASE === undefined) delete process.env.BACKEND_BASE_URL
    else process.env.BACKEND_BASE_URL = ORIGINAL_BASE
    if (ORIGINAL_KEY === undefined) delete process.env.INTERNAL_API_KEY
    else process.env.INTERNAL_API_KEY = ORIGINAL_KEY
  })

  describe('persistCars', () => {
    it('returns 0 without calling the backend for an empty batch', async () => {
      const n = await persistCars([])
      expect(n).toBe(0)
      expect(fetchSpy).not.toHaveBeenCalled()
    })

    it('maps pipeline fields onto the backend DTO (codes + price null)', async () => {
      fetchSpy.mockResolvedValueOnce(apiOk({ upserted: 1 }))
      const n = await persistCars([
        car({ price: null, translations: { en: { name: 'Toyota Wildlander' } } }),
      ])
      expect(n).toBe(1)

      const [url, init] = fetchSpy.mock.calls[0]
      expect(url).toBe('http://backend.test/api/internal/external-search/cars')
      expect((init as RequestInit).method).toBe('POST')
      const sent = JSON.parse((init as RequestInit).body as string)
      const dto = sent.cars[0]
      expect(dto.externalCode).toBe('guazi:123')
      expect(dto.transmissionCode).toBe('cvt')
      expect(dto.drivetrainCode).toBe('4wd')
      expect(dto.powertrainCode).toBe('hybrid')
      expect(dto.trimText).toBe('豪华版')
      expect(dto.price).toBeNull()
      expect(dto.translations.en.name).toBe('Toyota Wildlander')
    })

    it('sends the internal token header when configured', async () => {
      fetchSpy.mockResolvedValueOnce(apiOk({ upserted: 1 }))
      await persistCars([car()])
      const [, init] = fetchSpy.mock.calls[0]
      const h = (init as RequestInit).headers as Record<string, string>
      expect(h['X-Internal-Token']).toBe('secret-token')
    })

    it('omits the token header when no key is configured', async () => {
      delete process.env.INTERNAL_API_KEY
      fetchSpy.mockResolvedValueOnce(apiOk({ upserted: 1 }))
      await persistCars([car()])
      const [, init] = fetchSpy.mock.calls[0]
      const h = (init as RequestInit).headers as Record<string, string>
      expect(h['X-Internal-Token']).toBeUndefined()
    })

    it('throws BackendError on a non-OK HTTP response', async () => {
      fetchSpy.mockResolvedValueOnce({ ok: false, status: 401, statusText: 'Unauthorized' } as Response)
      await expect(persistCars([car()])).rejects.toBeInstanceOf(BackendError)
    })

    it('throws BackendError when the envelope code is not 200', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ code: 500, message: 'boom' }),
      } as Response)
      await expect(persistCars([car()])).rejects.toThrow('Backend error 500')
    })
  })

  describe('putCache', () => {
    it('POSTs the cache payload through', async () => {
      fetchSpy.mockResolvedValueOnce(apiOk(null))
      const req: CachePutRequest = {
        queryHash: 'abc',
        locale: 'en',
        normalizedTarget: { make: 'Toyota' },
        resultCodes: [{ externalCode: 'guazi:123', score: 92, bucket: 'exact' }],
        ttlHours: 6,
      }
      await putCache(req)
      const [url, init] = fetchSpy.mock.calls[0]
      expect(url).toBe('http://backend.test/api/internal/external-search/cache')
      const sent = JSON.parse((init as RequestInit).body as string)
      expect(sent.queryHash).toBe('abc')
      expect(sent.resultCodes[0].bucket).toBe('exact')
      expect(sent.ttlHours).toBe(6)
    })
  })

  describe('getCache', () => {
    it('builds a query string and returns the cache hit', async () => {
      const hit = {
        queryHash: 'abc',
        locale: 'en',
        hitCount: 3,
        cars: [{ car: { externalCode: 'guazi:123' }, score: 92, bucket: 'exact' }],
      }
      fetchSpy.mockResolvedValueOnce(apiOk(hit))
      const result = await getCache('abc', 'en')
      expect(result?.cars[0].car.externalCode).toBe('guazi:123')

      const [url, init] = fetchSpy.mock.calls[0]
      expect((init as RequestInit).method).toBe('GET')
      expect(url).toContain('/internal/external-search/cache?')
      expect(url).toContain('queryHash=abc')
      expect(url).toContain('locale=en')
    })

    it('returns null on a cache miss (null data payload)', async () => {
      fetchSpy.mockResolvedValueOnce(apiOk(null))
      const result = await getCache('missing', 'en')
      expect(result).toBeNull()
    })
  })
})
