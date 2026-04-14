const mockRow = {
  id: 1,
  car_code: 'TEST01',
  price: 100000,
  display_name: 'Test Car',
  brand_name: 'Toyota',
  brand_name_en: 'Toyota',
  model_name: 'Camry',
  model_name_en: 'Camry',
  mileage_label: '5万公里',
  capacity_label: '2.0L',
  category_type_label: 'Sedan',
  province_label: '广东',
  city_label: '深圳',
  plate_date: '2020-01-01',
  certified_dealer: 1,
  cover_image: null,
}

// Use jest.fn() inside the factory so hoisting works correctly
jest.mock('./pool', () => ({
  pool: {
    query: jest.fn().mockResolvedValue([[
      {
        id: 1,
        car_code: 'TEST01',
        price: 100000,
        display_name: 'Test Car',
        brand_name: 'Toyota',
        brand_name_en: 'Toyota',
        model_name: 'Camry',
        model_name_en: 'Camry',
        mileage_label: '5万公里',
        capacity_label: '2.0L',
        category_type_label: 'Sedan',
        province_label: '广东',
        city_label: '深圳',
        plate_date: '2020-01-01',
        certified_dealer: 1,
        cover_image: null,
      },
    ], []]),
  },
}))

import { searchCars, getBrands, getCarTypes, EXCHANGE_RATE } from './carQueries'
import { pool } from './pool'

// Get a reference to the mock after module resolution
const mockQuery = pool.query as jest.Mock

beforeEach(() => {
  mockQuery.mockClear()
  mockQuery.mockResolvedValue([[mockRow], []])
})

describe('searchCars', () => {
  it('includes LIKE clause when brand_name provided', async () => {
    await searchCars({ brand_name: 'Toyota' })
    const [sql] = mockQuery.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('LIKE')
  })

  it('converts max_price_usd to CNY', async () => {
    await searchCars({ max_price_usd: 20000 })
    const [, params] = mockQuery.mock.calls[0] as [string, number[]]
    const expected = Math.round(20000 * EXCHANGE_RATE)
    expect(params).toContain(expected)
  })

  it('returns results with no filters', async () => {
    const results = await searchCars({})
    expect(results.length).toBeGreaterThan(0)
  })
})

describe('getBrands', () => {
  it('calls query and returns array', async () => {
    mockQuery.mockResolvedValueOnce([[{ brand_id: 1, name: '丰田', name_en: 'Toyota' }], []])
    const brands = await getBrands()
    expect(mockQuery).toHaveBeenCalledTimes(1)
    expect(Array.isArray(brands)).toBe(true)
  })
})

describe('getCarTypes', () => {
  it('calls query and returns array', async () => {
    mockQuery.mockResolvedValueOnce([[{ category_type_label: 'SUV' }], []])
    const types = await getCarTypes()
    expect(mockQuery).toHaveBeenCalledTimes(1)
    expect(Array.isArray(types)).toBe(true)
  })
})
