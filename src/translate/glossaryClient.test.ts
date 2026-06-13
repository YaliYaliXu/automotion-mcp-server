import { fetchGlossary, clearGlossaryCache } from './glossaryClient'

const apiOk = <T>(data: T) =>
  ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({ code: 200, message: 'Success', data }),
  } as Response)

describe('glossaryClient', () => {
  const ORIGINAL_BASE = process.env.BACKEND_BASE_URL
  const ORIGINAL_KEY = process.env.INTERNAL_API_KEY
  let fetchSpy: jest.SpyInstance

  beforeEach(() => {
    process.env.BACKEND_BASE_URL = 'http://backend.test/api'
    process.env.INTERNAL_API_KEY = 'secret-token'
    fetchSpy = jest.spyOn(global, 'fetch')
    clearGlossaryCache()
  })
  afterEach(() => {
    fetchSpy.mockRestore()
    if (ORIGINAL_BASE === undefined) delete process.env.BACKEND_BASE_URL
    else process.env.BACKEND_BASE_URL = ORIGINAL_BASE
    if (ORIGINAL_KEY === undefined) delete process.env.INTERNAL_API_KEY
    else process.env.INTERNAL_API_KEY = ORIGINAL_KEY
  })

  it('fetches the glossary for a locale and sends the internal token header', async () => {
    fetchSpy.mockResolvedValueOnce(apiOk({ 自动挡: 'Automatic' }))
    const g = await fetchGlossary('en')
    expect(g).toEqual({ 自动挡: 'Automatic' })

    const [url, init] = fetchSpy.mock.calls[0]
    expect(url).toBe('http://backend.test/api/internal/glossary?locale=en')
    expect((init as RequestInit).method).toBe('GET')
    const h = (init as RequestInit).headers as Record<string, string>
    expect(h['X-Internal-Token']).toBe('secret-token')
  })

  it('omits the token header when no key is configured', async () => {
    delete process.env.INTERNAL_API_KEY
    fetchSpy.mockResolvedValueOnce(apiOk({}))
    await fetchGlossary('en')
    const [, init] = fetchSpy.mock.calls[0]
    const h = (init as RequestInit).headers as Record<string, string>
    expect(h['X-Internal-Token']).toBeUndefined()
  })

  it('caches the result so a second call within the TTL does not refetch', async () => {
    fetchSpy.mockResolvedValueOnce(apiOk({ 自动挡: 'Automatic' }))
    await fetchGlossary('en')
    const again = await fetchGlossary('en')
    expect(again).toEqual({ 自动挡: 'Automatic' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('caches per locale independently', async () => {
    fetchSpy.mockResolvedValueOnce(apiOk({ 自动挡: 'Automatic' }))
    fetchSpy.mockResolvedValueOnce(apiOk({ 自动挡: 'Автомат' }))
    expect(await fetchGlossary('en')).toEqual({ 自动挡: 'Automatic' })
    expect(await fetchGlossary('ru')).toEqual({ 自动挡: 'Автомат' })
    expect(fetchSpy).toHaveBeenCalledTimes(2)
  })

  it('resolves to an empty map on a non-OK HTTP response', async () => {
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Error' } as Response)
    expect(await fetchGlossary('en')).toEqual({})
  })

  it('resolves to an empty map when the envelope code is not 200', async () => {
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => ({ code: 401, message: 'Unauthorized' }),
    } as Response)
    expect(await fetchGlossary('en')).toEqual({})
  })

  it('resolves to an empty map when fetch rejects', async () => {
    fetchSpy.mockRejectedValueOnce(new Error('network down'))
    expect(await fetchGlossary('en')).toEqual({})
  })
})
