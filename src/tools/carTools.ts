import OpenAI from 'openai'
import { getBrands, getCarTypes, getModelsForBrand } from '../db/carQueries'

export let lastSearchArgs: Record<string, unknown> | null = null

export const toolDefinitions: OpenAI.Chat.ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'search_cars',
      description:
        'Search inventory. Call as soon as brand AND model are known, or the user wants results now ' +
        '("just search", "any", "直接搜"). Include every criterion already stated. Do not wait for body type, mileage, or budget.',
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
      // Just record the extracted criteria — the actual search runs through
      // the search pipeline in runExternalSearch (handleChatRequest: carstat
      // mirror first, then the web tier), not through am_cars. Reporting an
      // am_cars count here would mislead: the AI-mode UI doesn't render that
      // inventory, so a count like "212 cars" would not correspond to
      // anything the user sees. Return a neutral confirmation instead;
      // qwenChat's prompt instructs the LLM to reply with a generic
      // "Searching..." message.
      lastSearchArgs = args
      return 'Search criteria captured. Fetching results now.'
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
