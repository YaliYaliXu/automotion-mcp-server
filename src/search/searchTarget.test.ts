const mockCreate = jest.fn()

jest.mock('openai', () =>
  jest.fn().mockImplementation(() => ({
    chat: { completions: { create: mockCreate } },
  }))
)

const mockResolveSearchIds = jest.fn()
jest.mock('../db/carQueries', () => ({
  resolveSearchIds: (...args: unknown[]) => mockResolveSearchIds(...args),
}))

import { parseSearchTarget, sanitizeSearchTarget } from './searchTarget'

/** Build an OpenAI-style response that calls set_search_target with `args`. */
const makeExtraction = (args: object) => ({
  choices: [{
    message: {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'tc1', function: { name: 'set_search_target', arguments: JSON.stringify(args) } }],
    },
  }],
})

describe('parseSearchTarget', () => {
  beforeEach(() => {
    mockCreate.mockReset()
    mockResolveSearchIds.mockReset()
    mockResolveSearchIds.mockResolvedValue({})
  })

  it('extracts fields and normalises them onto the target', async () => {
    mockCreate.mockResolvedValueOnce(makeExtraction({
      make: 'Toyota', model: 'Wildlander', year: 2022,
      displacement: 2.0, transmission: 'CVT', drivetrain: '4WD',
      powertrain: 'gasoline', trim: 'Luxury Plus Edition',
      price_max_usd: 30000, mileage_max_km: 50000, location: 'Shanghai',
    }))
    const { target } = await parseSearchTarget([{ role: 'user', content: 'find me a car' }], 'en')
    expect(target).toMatchObject({
      make: 'Toyota', model: 'Wildlander', year: 2022, displacement: 2.0,
      transmission: 'CVT', drivetrain: '4WD', powertrain: 'gasoline',
      trim: 'Luxury Plus Edition', priceMax: 30000, mileageMax: 50000,
      location: 'Shanghai', locale: 'en',
    })
  })

  it('keeps English spellings and body type for the mirror lookup', async () => {
    mockCreate.mockResolvedValueOnce(makeExtraction({ make: '丰田', model: '威兰达', make_en: 'Toyota', model_en: 'Wildlander', body_type: 'suv' }))
    const { target } = await parseSearchTarget([{ role: 'user', content: '丰田威兰达' }], 'zh')
    expect(target).toMatchObject({ make: '丰田', model: '威兰达', makeEn: 'Toyota', modelEn: 'Wildlander', bodyType: 'suv' })
  })

  it('drops English spellings that just repeat the original', async () => {
    mockCreate.mockResolvedValueOnce(makeExtraction({ make: 'Toyota', model: 'Camry', make_en: 'Toyota', model_en: 'Camry' }))
    const { target } = await parseSearchTarget([{ role: 'user', content: 'Toyota Camry' }], 'en')
    expect(target.makeEn).toBeUndefined()
    expect(target.modelEn).toBeUndefined()
  })

  it('resolves make/model against the dictionary', async () => {
    mockCreate.mockResolvedValueOnce(makeExtraction({ make: 'Toyota', model: 'Camry' }))
    mockResolveSearchIds.mockResolvedValueOnce({ brand_id: 7, model_id: 42 })
    const { target } = await parseSearchTarget([{ role: 'user', content: 'Toyota Camry' }], 'en')
    expect(mockResolveSearchIds).toHaveBeenCalledWith('Toyota', 'Camry')
    expect(target.brandId).toBe(7)
    expect(target.modelId).toBe(42)
  })

  it('is ready when make and model are present', async () => {
    mockCreate.mockResolvedValueOnce(makeExtraction({ make: 'Toyota', model: 'Camry' }))
    const result = await parseSearchTarget([{ role: 'user', content: 'Toyota Camry' }], 'en')
    expect(result.ready).toBe(true)
    expect(result.missingSlots).toEqual([])
  })

  it('is not ready and lists missing slots in priority order', async () => {
    mockCreate.mockResolvedValueOnce(makeExtraction({ make: 'Toyota' }))
    const result = await parseSearchTarget([{ role: 'user', content: 'Toyota' }], 'en')
    expect(result.ready).toBe(false)
    expect(result.missingSlots[0]).toBe('model')
    expect(result.missingSlots).not.toContain('make')
  })

  it('becomes ready when the user opts out via any_preference', async () => {
    mockCreate.mockResolvedValueOnce(makeExtraction({ make: 'Toyota', any_preference: true }))
    const result = await parseSearchTarget([{ role: 'user', content: 'Toyota, just search' }], 'en')
    expect(result.anyPreference).toBe(true)
    expect(result.ready).toBe(true)
    expect(result.missingSlots).toEqual([])
  })

  it('does not call the dictionary when no make was extracted', async () => {
    mockCreate.mockResolvedValueOnce(makeExtraction({}))
    const result = await parseSearchTarget([{ role: 'user', content: 'hi' }], 'en')
    expect(mockResolveSearchIds).not.toHaveBeenCalled()
    expect(result.ready).toBe(false)
  })

  it('tolerates malformed tool arguments', async () => {
    mockCreate.mockResolvedValueOnce({
      choices: [{ message: { role: 'assistant', content: null,
        tool_calls: [{ id: 'tc1', function: { name: 'set_search_target', arguments: '{bad json' } }] } }],
    })
    const result = await parseSearchTarget([{ role: 'user', content: 'hi' }], 'en')
    expect(result.target).toEqual({ locale: 'en' })
    expect(result.ready).toBe(false)
  })
})

describe('sanitizeSearchTarget', () => {
  it('keeps only known, well-typed fields and forces the request locale', () => {
    const t = sanitizeSearchTarget(
      { make: ' BMW ', model: 'X5', year: 2022, priceMax: '20000', locale: 'ru', evil: 'x', makeZh: 42 },
      'en'
    )
    expect(t).toEqual({ make: 'BMW', model: 'X5', year: 2022, locale: 'en' })
  })

  it('returns null without a make or for non-objects', () => {
    expect(sanitizeSearchTarget({ model: 'X5' }, 'en')).toBeNull()
    expect(sanitizeSearchTarget('BMW', 'en')).toBeNull()
    expect(sanitizeSearchTarget(null, 'en')).toBeNull()
  })
})
