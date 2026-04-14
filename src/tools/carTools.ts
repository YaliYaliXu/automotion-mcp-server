import OpenAI from 'openai'
import { searchCars, getBrands, getCarTypes, getModelsForBrand, EXCHANGE_RATE } from '../db/carQueries'

export let lastSearchArgs: Record<string, unknown> | null = null

export const toolDefinitions: OpenAI.Chat.ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'search_cars',
      description: 'Search the car inventory. Use when you have enough context about what the user wants.',
      parameters: {
        type: 'object',
        properties: {
          brand_name: { type: 'string', description: 'Car brand in English or Chinese e.g. "Toyota" or "丰田"' },
          model_name: { type: 'string', description: 'Model name e.g. "Camry" or "凯美瑞"' },
          car_type: { type: 'string', description: 'Body type e.g. "SUV", "Sedan", "Pickup"' },
          max_price_usd: { type: 'number', description: 'Max price in USD' },
          min_price_usd: { type: 'number', description: 'Min price in USD' },
          certified_dealer: { type: 'boolean', description: 'Only certified dealer cars' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_brands',
      description: 'Get all car brands in inventory. Use when unsure how to spell a brand or to show options.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_car_types',
      description: 'Get all available car body types (SUV, Sedan, etc.) in inventory.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_models_for_brand',
      description: 'Get available models for a specific brand.',
      parameters: {
        type: 'object',
        properties: {
          brand_name: { type: 'string', description: 'The brand name to look up' },
        },
        required: ['brand_name'],
      },
    },
  },
]

export async function executeTool(name: string, args: Record<string, unknown>): Promise<string> {
  switch (name) {
    case 'search_cars': {
      lastSearchArgs = args
      const results = await searchCars(args as Parameters<typeof searchCars>[0])
      if (results.length === 0) return 'No cars found matching those criteria.'
      return results
        .map((r, i) => {
          const priceUsd = r.price ? Math.round(Number(r.price) / EXCHANGE_RATE) : null
          const year = r.plate_date ? String(r.plate_date).substring(0, 4) : 'N/A'
          const price = priceUsd ? `$${priceUsd.toLocaleString()}` : 'Price Negotiable'
          return `${i + 1}. ${r.display_name} — ${price} | ${year} | ${r.mileage_label || 'N/A'} | ${r.category_type_label || 'N/A'} | car_code: ${r.car_code}`
        })
        .join('\n')
    }
    case 'get_brands': {
      const brands = await getBrands()
      if (brands.length === 0) return 'No brands found.'
      return brands.map((b) => `${b.name} / ${b.name_en}`).join('\n')
    }
    case 'get_car_types': {
      const types = await getCarTypes()
      if (types.length === 0) return 'No car types found.'
      return types.join(', ')
    }
    case 'get_models_for_brand': {
      const models = await getModelsForBrand(String(args.brand_name || ''))
      if (models.length === 0) return 'No models found for that brand.'
      return models.map((m) => `${m.name} / ${m.name_en}`).join('\n')
    }
    default:
      return `Unknown tool: ${name}`
  }
}
