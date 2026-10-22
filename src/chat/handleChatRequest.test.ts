import { handleChatRequest } from './handleChatRequest'
import type { CarCard, PipelineResult } from '../search/pipeline'

jest.mock('./qwenChat', () => {
  const actual = jest.requireActual('./qwenChat') as typeof import('./qwenChat')
  return { ...actual, chat: jest.fn() }
})
jest.mock('../db/carQueries', () => ({ resolveSearchIds: jest.fn() }))
jest.mock('../search/pipeline', () => ({
  runExternalSearch: jest.fn(),
  webSearchEnabled: () => process.env.EXTERNAL_SEARCH_ENABLED !== 'false' && !!process.env.TAVILY_API_KEY,
}))
jest.mock('../search/searchTarget', () => ({ parseSearchTarget: jest.fn() }))

import { chat } from './qwenChat'
import { resolveSearchIds } from '../db/carQueries'
import { runExternalSearch } from '../search/pipeline'
import { parseSearchTarget } from '../search/searchTarget'
import { SEARCHING_REPLY } from './qwenChat'

const mocked = <T extends (...a: never[]) => unknown>(fn: T) => fn as unknown as jest.Mock

const messages = [{ role: 'user' as const, content: 'Toyota Wildlander' }]

const card = (over: Partial<CarCard> = {}): CarCard => ({
  externalCode: 'carstat:1', tier: 'local', source: 'dongchedi', sourceUrl: 'u', price: 150000, score: 90, bucket: 'exact', ...over,
})

const pipelineOk = (cars: CarCard[]): PipelineResult => ({
  status: 'ok', target: { make: 'Toyota', model: 'Wildlander', locale: 'en' }, cars, fromCache: false,
})

describe('handleChatRequest', () => {
  const ORIGINAL_TAVILY = process.env.TAVILY_API_KEY
  const ORIGINAL_FLAG = process.env.EXTERNAL_SEARCH_ENABLED

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.TAVILY_API_KEY = 'tvly-test'
    delete process.env.EXTERNAL_SEARCH_ENABLED
    mocked(resolveSearchIds).mockResolvedValue({ brand_id: 10, model_id: 20, model_ids: [20, 21, 22] })
    mocked(runExternalSearch).mockResolvedValue(pipelineOk([card()]))
    mocked(parseSearchTarget).mockResolvedValue({
      ready: false,
      target: { locale: 'en' },
      missingSlots: ['make'],
      anyPreference: false,
    })
  })
  afterEach(() => {
    if (ORIGINAL_TAVILY === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = ORIGINAL_TAVILY
    if (ORIGINAL_FLAG === undefined) delete process.env.EXTERNAL_SEARCH_ENABLED
    else process.env.EXTERNAL_SEARCH_ENABLED = ORIGINAL_FLAG
  })

  it('returns reply only (no filters/cars) when the assistant did not search', async () => {
    mocked(chat).mockResolvedValue({ reply: 'What brand?', searchArgs: null })
    const res = await handleChatRequest(messages, 'en')
    expect(res.reply).toBe('What brand?')
    expect(res.filters).toBeNull()
    expect(res.cars).toEqual([])
    expect(res.webSearch).toBeNull()
    expect(runExternalSearch).not.toHaveBeenCalled()
    expect(parseSearchTarget).toHaveBeenCalled()
  })

  it('searches anyway when the assistant asked a question but the prompt already has brand+model', async () => {
    mocked(chat).mockResolvedValue({ reply: 'What body type?', searchArgs: null })
    mocked(parseSearchTarget).mockResolvedValue({
      ready: true,
      target: { make: 'BMW', model: 'X5', year: 2022, locale: 'en' },
      missingSlots: [],
      anyPreference: false,
    })
    const res = await handleChatRequest([{ role: 'user', content: 'BMW X5 2022' }], 'en')
    expect(res.reply).toBe(SEARCHING_REPLY.en)
    expect(res.filters).toMatchObject({ brand_name: 'BMW', model_name: 'X5', brand_id: 10 })
    expect(res.cars).toHaveLength(1)
    expect(runExternalSearch).toHaveBeenCalled()
  })

  it('resolves filters and runs external search when the assistant searches', async () => {
    mocked(chat).mockResolvedValue({ reply: 'Found cars!', searchArgs: { brand_name: 'Toyota', model_name: 'Wildlander' } })
    const res = await handleChatRequest(messages, 'en')
    expect(res.filters).toMatchObject({ brand_name: 'Toyota', brand_id: 10, model_id: 20, model_ids: [20, 21, 22] })
    expect(res.cars).toHaveLength(1)
    expect(res.cars[0].externalCode).toBe('carstat:1')
    expect(runExternalSearch).toHaveBeenCalledWith(messages, 'en', { model: undefined })
    expect(res.webSearch).toEqual({ target: { make: 'Toyota', model: 'Wildlander', locale: 'en' } })
  })

  it('still returns filters when external search yields non-ok', async () => {
    mocked(chat).mockResolvedValue({ reply: 'ok', searchArgs: { brand_name: 'Toyota' } })
    mocked(runExternalSearch).mockResolvedValue({ status: 'no_results', target: { locale: 'en' }, cars: [], fromCache: false })
    const res = await handleChatRequest(messages, 'en')
    expect(res.cars).toEqual([])
    expect(res.filters).toMatchObject({ brand_name: 'Toyota' })
  })

  it('degrades to empty cars when the external pipeline throws', async () => {
    mocked(chat).mockResolvedValue({ reply: 'ok', searchArgs: { brand_name: 'Toyota' } })
    mocked(runExternalSearch).mockRejectedValue(new Error('tavily down'))
    const res = await handleChatRequest(messages, 'en')
    expect(res.cars).toEqual([])
    expect(res.reply).toBe('ok')
  })

  it('still runs the local tier without a Tavily key, but offers no web tier', async () => {
    delete process.env.TAVILY_API_KEY
    mocked(chat).mockResolvedValue({ reply: 'ok', searchArgs: { brand_name: 'Toyota' } })
    const res = await handleChatRequest(messages, 'en')
    expect(runExternalSearch).toHaveBeenCalled()
    expect(res.cars).toHaveLength(1)
    expect(res.webSearch).toBeNull()
  })

  it('offers no web tier when external web search is explicitly disabled', async () => {
    process.env.EXTERNAL_SEARCH_ENABLED = 'false'
    mocked(chat).mockResolvedValue({ reply: 'ok', searchArgs: { brand_name: 'Toyota' } })
    const res = await handleChatRequest(messages, 'en')
    expect(res.webSearch).toBeNull()
  })

  it('offers the web tier even when the local tier finds nothing', async () => {
    mocked(chat).mockResolvedValue({ reply: 'ok', searchArgs: { brand_name: 'Toyota' } })
    mocked(runExternalSearch).mockResolvedValue({ status: 'no_results', target: { make: 'Toyota', locale: 'en' }, cars: [], fromCache: false })
    const res = await handleChatRequest(messages, 'en')
    expect(res.webSearch).toEqual({ target: { make: 'Toyota', locale: 'en' } })
  })

  it('offers no web tier while the parser still needs more info', async () => {
    mocked(chat).mockResolvedValue({ reply: 'ok', searchArgs: { brand_name: 'Toyota' } })
    mocked(runExternalSearch).mockResolvedValue({ status: 'need_more_info', target: { make: 'Toyota', locale: 'en' }, missingSlots: ['model'], cars: [], fromCache: false })
    const res = await handleChatRequest(messages, 'en')
    expect(res.webSearch).toBeNull()
  })

  it('still returns filters even when resolveSearchIds fails', async () => {
    mocked(chat).mockResolvedValue({ reply: 'ok', searchArgs: { brand_name: 'Toyota' } })
    mocked(resolveSearchIds).mockRejectedValue(new Error('db down'))
    const res = await handleChatRequest(messages, 'en')
    expect(res.filters).toMatchObject({ brand_name: 'Toyota' })
  })
})
