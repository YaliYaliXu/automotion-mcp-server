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

import { htmlToText, deriveExternalCode, extractCar } from './extract'
import type { ListingHit } from './tavily'

const hit: ListingHit = {
  url: 'https://en.guazi.com/car/123456',
  title: 'Toyota Wildlander',
  snippet: '',
  source: 'guazi',
}

/** OpenAI-style response calling set_extracted_car with `args`. */
const makeExtract = (args: object) => ({
  choices: [{
    message: {
      role: 'assistant', content: null,
      tool_calls: [{ id: 'tc1', function: { name: 'set_extracted_car', arguments: JSON.stringify(args) } }],
    },
  }],
})

describe('htmlToText', () => {
  it('strips tags, scripts and styles, collapsing whitespace', () => {
    const html = '<html><head><style>.a{color:red}</style><script>var x=1</script></head>' +
      '<body><h1>Toyota   Wildlander</h1><p>2.0L&nbsp;CVT</p></body></html>'
    const text = htmlToText(html)
    expect(text).toBe('Toyota Wildlander 2.0L CVT')
    expect(text).not.toContain('color:red')
    expect(text).not.toContain('var x')
  })
})

describe('deriveExternalCode', () => {
  it('uses the long numeric id from the path', () => {
    expect(deriveExternalCode('https://en.guazi.com/car/123456', 'guazi')).toBe('guazi:123456')
    expect(deriveExternalCode('https://www.dongchedi.com/usedcar/987654', 'dongchedi')).toBe('dongchedi:987654')
  })

  it('reads the listing id from a query param, ignoring path year segments (che168)', () => {
    // ZH detail URL: id is in ?infoid=, and the path has an unrelated /2023/ year.
    expect(
      deriveExternalCode('https://pcm.che168.com/2023/cardetail_rn/index?infoid=52341987', 'che168')
    ).toBe('che168:52341987')
    // EN detail URL: id is in the path.
    expect(
      deriveExternalCode('https://global.che168.com/en/detail/52341987', 'che168')
    ).toBe('che168:52341987')
  })

  it('falls back to a stable hash when no id is present', () => {
    const a = deriveExternalCode('https://en.guazi.com/listing', 'guazi')
    const b = deriveExternalCode('https://en.guazi.com/listing', 'guazi')
    expect(a).toBe(b)
    expect(a.startsWith('guazi:')).toBe(true)
  })
})

describe('extractCar', () => {
  beforeEach(() => {
    mockCreate.mockReset()
    mockResolveSearchIds.mockReset()
    mockResolveSearchIds.mockResolvedValue({})
  })

  it('maps extracted fields onto an ExtractedCar with identity + content hash', async () => {
    mockCreate.mockResolvedValueOnce(makeExtract({
      make: 'Toyota', model: 'Wildlander', name: '丰田 威兰达 2022款 2.0L CVT 四驱',
      price_cny: 180000, mileage_km: 30000, model_year: 2022, register_date: '2022-03',
      displacement_l: 2.0, transmission: 'CVT', drivetrain: '4WD', powertrain: 'gasoline',
      trim: '豪华版', province: '上海', city: '上海', cover_image: 'https://img/x.jpg',
      images: ['https://img/x.jpg', 'https://img/y.jpg'],
    }))
    const car = await extractCar(hit, '<html>...</html>', 'en')
    expect(car).not.toBeNull()
    expect(car!).toMatchObject({
      externalCode: 'guazi:123456', source: 'guazi', sourceUrl: hit.url,
      make: 'Toyota', model: 'Wildlander', price: 180000, mileage: 30000,
      modelYear: 2022, registerDate: '2022-03', displacement: 2.0,
      transmission: 'CVT', drivetrain: '4WD', powertrain: 'gasoline', trim: '豪华版',
      provinceLabel: '上海', cityLabel: '上海', coverImage: 'https://img/x.jpg',
    })
    expect(car!.images).toEqual(['https://img/x.jpg', 'https://img/y.jpg'])
    expect(car!.contentHash).toMatch(/^[a-f0-9]{32}$/)
  })

  it('keeps the car with price null when no price is extractable (Support fallback)', async () => {
    mockCreate.mockResolvedValueOnce(makeExtract({ make: 'Toyota', model: 'Wildlander', name: 'Toyota Wildlander' }))
    const car = await extractCar(hit, '<html>...</html>', 'en')
    expect(car).not.toBeNull()
    expect(car!.price).toBeNull()
  })

  it('returns null when the page is not a parseable car listing', async () => {
    mockCreate.mockResolvedValueOnce(makeExtract({}))
    const car = await extractCar(hit, '<html>404</html>', 'en')
    expect(car).toBeNull()
  })

  it('resolves make/model against the dictionary', async () => {
    mockCreate.mockResolvedValueOnce(makeExtract({ make: 'Toyota', model: 'Camry', name: 'Toyota Camry' }))
    mockResolveSearchIds.mockResolvedValueOnce({ brand_id: 7, model_id: 42 })
    const car = await extractCar(hit, '<html>...</html>', 'en')
    expect(mockResolveSearchIds).toHaveBeenCalledWith('Toyota', 'Camry')
    expect(car!.brandId).toBe(7)
    expect(car!.modelId).toBe(42)
  })

  it('tolerates malformed tool arguments by returning null', async () => {
    mockCreate.mockResolvedValueOnce({
      choices: [{ message: { role: 'assistant', content: null,
        tool_calls: [{ id: 'tc1', function: { name: 'set_extracted_car', arguments: '{bad' } }] } }],
    })
    const car = await extractCar(hit, '<html>...</html>', 'en')
    expect(car).toBeNull()
  })
})
