jest.mock('./pool', () => ({ pool: { query: jest.fn() } }))
jest.mock('./carQueries', () => ({ EXCHANGE_RATE: 7 }))

import { pool } from './pool'
import { resolveMirrorIds, queryMirror, mapMirrorRow, priceCny, searchMirror, type MirrorRow } from './carstatMirror'
import type { SearchTarget } from '../search/searchTarget'

const query = pool.query as unknown as jest.Mock

const target = (over: Partial<SearchTarget> = {}): SearchTarget => ({ make: 'BMW', model: 'X5', locale: 'en', ...over })

const row = (over: Partial<MirrorRow> = {}): MirrorRow => ({
  carstat_id: 'abc',
  year: 2022,
  brand_name: 'BMW',
  model_name: 'X5',
  badge: 'xDrive30Li M Sport',
  transmission_name: 'automatic',
  fuel_name: 'gasoline',
  engine_volume: 2998,
  primary_source_name: 'dongchedi',
  primary_domain: 'dongchedi.com',
  primary_url: 'https://www.dongchedi.com/usedcar/1',
  primary_price: 358000,
  primary_currency: 'cny',
  primary_odometer: 34700,
  primary_cover_image: 'https://img/1.webp',
  primary_title_json: { en: 'BMW X5 2022 xDrive 30Li' },
  ...over,
})

const BRAND = { brand_id: 99, carstat_brand_id: 16, name: '宝马', name_en: 'BMW' }

beforeEach(() => query.mockReset())

describe('resolveMirrorIds', () => {
  it('returns null without a make or when the brand has no carstat mapping', async () => {
    expect(await resolveMirrorIds({ locale: 'en' })).toBeNull()
    query.mockResolvedValueOnce([[]])
    expect(await resolveMirrorIds(target())).toBeNull()
  })

  it('resolves brand only when no model is given', async () => {
    query.mockResolvedValueOnce([[BRAND]])
    expect(await resolveMirrorIds(target({ model: undefined }))).toEqual({ carstatBrandId: 16, carstatModelIds: [] })
    expect(query).toHaveBeenCalledTimes(1)
  })

  it('prefers exact series names (incl. brand-prefixed "宝马X5") over LIKE matches', async () => {
    query.mockResolvedValueOnce([[BRAND]]).mockResolvedValueOnce([[{ carstat_model_id: 1665 }]])
    const ids = await resolveMirrorIds(target())
    expect(ids).toEqual({ carstatBrandId: 16, carstatModelIds: [1665] })
    const [sql, params] = query.mock.calls[1]
    expect(sql).toContain('name IN (?)')
    expect(params[1]).toEqual(expect.arrayContaining(['X5', '宝马X5', 'BMW X5']))
  })

  it('falls through series LIKE and per-variant names, then to model_name LIKE', async () => {
    query
      .mockResolvedValueOnce([[BRAND]])
      .mockResolvedValueOnce([[]]) // exact series
      .mockResolvedValueOnce([[]]) // series LIKE
      .mockResolvedValueOnce([[]]) // variant names
    const ids = await resolveMirrorIds(target({ model: '威兰达', modelEn: 'Wildlander' }))
    expect(query).toHaveBeenCalledTimes(4)
    expect(ids).toEqual({ carstatBrandId: 16, carstatModelIds: [], modelNameLike: 'Wildlander' })
  })

  it('uses English make/model spellings from the parser', async () => {
    query.mockResolvedValueOnce([[BRAND]]).mockResolvedValueOnce([[{ carstat_model_id: 1005615 }]])
    await resolveMirrorIds(target({ make: '丰田', makeEn: 'Toyota', model: '威兰达', modelEn: 'Wildlander' }))
    expect(query.mock.calls[0][1][0]).toEqual(['丰田', 'Toyota'])
    expect(query.mock.calls[1][1][1]).toEqual(expect.arrayContaining(['威兰达', 'Wildlander']))
  })
})

describe('queryMirror', () => {
  it('filters on indexed ids + active status, and orders by freshness by default', async () => {
    query.mockResolvedValueOnce([[]])
    await queryMirror(target(), { carstatBrandId: 16, carstatModelIds: [1665] }, 200)
    const [sql, params] = query.mock.calls[0]
    expect(sql).toMatch(/status = 'active' AND has_active_listing = 1 AND carstat_brand_id = \?/)
    expect(sql).toContain('carstat_model_id IN (?)')
    expect(sql).toMatch(/ORDER BY last_seen_at DESC\s+LIMIT \?/)
    expect(params).toEqual([16, [1665], 200])
  })

  it('applies USD price limits across mixed currencies and a mileage cap', async () => {
    query.mockResolvedValueOnce([[]])
    await queryMirror(target({ priceMax: 20000, priceMin: 5000, mileageMax: 80000 }), { carstatBrandId: 16, carstatModelIds: [] }, 10)
    const [sql, params] = query.mock.calls[0]
    expect(sql).toContain(`CASE WHEN LOWER(primary_currency) = 'usd' THEN primary_price ELSE primary_price / ? END) <= ?`)
    expect(sql).toContain('primary_odometer <= ?')
    expect(params).toEqual([16, 7, 20000, 7, 5000, 80000, 10])
  })

  it('boosts (not filters) year, fuel, transmission, engine size and body type', async () => {
    query.mockResolvedValueOnce([[]])
    await queryMirror(
      target({ year: 2022, powertrain: 'phev', transmission: 'AT', displacement: 2.0, bodyType: 'suv' }),
      { carstatBrandId: 16, carstatModelIds: [], modelNameLike: 'X5' },
      10
    )
    const [sql, params] = query.mock.calls[0]
    expect(sql).toContain('model_name LIKE ?')
    expect(sql).not.toMatch(/WHERE[^]*year = \?[^]*ORDER BY/)
    expect(sql).toMatch(/ORDER BY \(IFNULL\(year = \?, 0\) \* 25/)
    expect(params).toEqual([16, '%X5%', 2022, 2000, ['plug_in_hybrid'], ['automatic'], ['suv'], 10])
  })
})

describe('mapMirrorRow', () => {
  it('maps to the pipeline shape with our CS- car code and normalized enums', () => {
    expect(mapMirrorRow(row(), 'en')).toMatchObject({
      externalCode: 'carstat:abc',
      carCode: 'CS-abc',
      source: 'dongchedi',
      name: 'BMW X5 2022 xDrive 30Li',
      price: 358000,
      mileage: 34700,
      modelYear: 2022,
      displacement: 2.998,
      transmission: 'AT',
      powertrain: 'gasoline',
      coverImage: 'https://img/1.webp',
    })
  })

  it('replaces a Chinese "en" title with structured English for non-zh locales', () => {
    const r = row({ badge: null, primary_title_json: JSON.stringify({ en: '宝马 2020款 X5 2.0T' }) })
    expect(mapMirrorRow(r, 'en').name).toBe('2022 BMW X5')
    expect(mapMirrorRow(r, 'zh').name).toBe('宝马 2020款 X5 2.0T')
  })

  it('converts che168 USD prices to CNY', () => {
    expect(priceCny({ primary_price: 15240, primary_currency: 'usd' })).toBe(106680)
    expect(priceCny({ primary_price: 98000, primary_currency: 'cny' })).toBe(98000)
    expect(priceCny({ primary_price: null, primary_currency: null })).toBeNull()
  })
})

describe('searchMirror', () => {
  it('returns null when ids cannot be resolved, so the caller can fall back', async () => {
    query.mockResolvedValueOnce([[]])
    expect(await searchMirror(target(), 10)).toBeNull()
  })

  it('resolves then queries and maps', async () => {
    query
      .mockResolvedValueOnce([[BRAND]])
      .mockResolvedValueOnce([[{ carstat_model_id: 1665 }]])
      .mockResolvedValueOnce([[row()]])
    const cars = await searchMirror(target(), 10)
    expect(cars).toHaveLength(1)
    expect(cars?.[0].carCode).toBe('CS-abc')
  })
})
