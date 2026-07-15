import { handleChatRequest } from './handleChatRequest'
import type { CarCard, PipelineResult } from '../search/pipeline'

jest.mock('./qwenChat', () => ({ chat: jest.fn() }))
jest.mock('../db/carQueries', () => ({ resolveSearchIds: jest.fn() }))
jest.mock('../search/pipeline', () => ({ runExternalSearch: jest.fn() }))

import { chat } from './qwenChat'
import { resolveSearchIds } from '../db/carQueries'
import { runExternalSearch } from '../search/pipeline'

const mocked = <T extends (...a: never[]) => unknown>(fn: T) => fn as unknown as jest.Mock

const messages = [{ role: 'user' as const, content: 'Toyota Wildlander' }]

const card = (over: Partial<CarCard> = {}): CarCard => ({
  externalCode: 'guazi:1', source: 'guazi', sourceUrl: 'u', price: 150000, score: 90, bucket: 'exact', ...over,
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
    expect(runExternalSearch).not.toHaveBeenCalled()
  })

  it('resolves filters and runs external search when the assistant searches', async () => {
    mocked(chat).mockResolvedValue({ reply: 'Found cars!', searchArgs: { brand_name: 'Toyota', model_name: 'Wildlander' } })
    const res = await handleChatRequest(messages, 'en')
    expect(res.filters).toMatchObject({ brand_name: 'Toyota', brand_id: 10, model_id: 20, model_ids: [20, 21, 22] })
    expect(res.cars).toHaveLength(1)
    expect(res.cars[0].externalCode).toBe('guazi:1')
    expect(runExternalSearch).toHaveBeenCalledWith(messages, 'en', { model: undefined })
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

  it('skips external search when no Tavily key is configured', async () => {
    delete process.env.TAVILY_API_KEY
    mocked(chat).mockResolvedValue({ reply: 'ok', searchArgs: { brand_name: 'Toyota' } })
    const res = await handleChatRequest(messages, 'en')
    expect(runExternalSearch).not.toHaveBeenCalled()
    expect(res.cars).toEqual([])
  })

  it('skips external search when explicitly disabled', async () => {
    process.env.EXTERNAL_SEARCH_ENABLED = 'false'
    mocked(chat).mockResolvedValue({ reply: 'ok', searchArgs: { brand_name: 'Toyota' } })
    await handleChatRequest(messages, 'en')
    expect(runExternalSearch).not.toHaveBeenCalled()
  })

  it('still returns filters even when resolveSearchIds fails', async () => {
    mocked(chat).mockResolvedValue({ reply: 'ok', searchArgs: { brand_name: 'Toyota' } })
    mocked(resolveSearchIds).mockRejectedValue(new Error('db down'))
    const res = await handleChatRequest(messages, 'en')
    expect(res.filters).toMatchObject({ brand_name: 'Toyota' })
  })
})
