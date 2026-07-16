jest.mock('../db/carQueries', () => ({
  searchCars: jest.fn().mockResolvedValue([{
    car_code: 'T01',
    display_name: 'Toyota Camry',
    price: 100000,
    plate_date: '2020-01-01',
    mileage_label: '5万公里',
    category_type_label: 'Sedan',
  }]),
  countCars: jest.fn().mockResolvedValue(1),
  getBrands: jest.fn().mockResolvedValue([{ name: '丰田', name_en: 'Toyota' }]),
  getCarTypes: jest.fn().mockResolvedValue(['SUV', 'Sedan']),
  getModelsForBrand: jest.fn().mockResolvedValue([{ name: '凯美瑞', name_en: 'Camry' }]),
  EXCHANGE_RATE: 7.1,
}))

import { executeTool } from './carTools'

describe('executeTool', () => {
  it('search_cars returns a neutral confirmation (no local-DB count)', async () => {
    const result = await executeTool('search_cars', { car_type: 'SUV' })
    expect(result).toContain('Search criteria captured')
    expect(result).not.toMatch(/\d+ cars/) // no count reported — the LLM must not display a stale local-DB count
  })

  it('get_brands returns brand list', async () => {
    const result = await executeTool('get_brands', {})
    expect(result).toContain('Toyota')
  })

  it('get_car_types returns type list', async () => {
    const result = await executeTool('get_car_types', {})
    expect(result).toContain('SUV')
  })

  it('get_models_for_brand returns model list', async () => {
    const result = await executeTool('get_models_for_brand', { brand_name: 'Toyota' })
    expect(result).toContain('Camry')
  })
})
