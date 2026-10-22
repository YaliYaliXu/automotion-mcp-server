const mockCreate = jest.fn()

jest.mock('openai', () =>
  jest.fn().mockImplementation(() => ({
    chat: {
      completions: {
        create: mockCreate,
      },
    },
  }))
)

jest.mock('../tools/carTools', () => ({
  toolDefinitions: [],
  executeTool: jest.fn().mockResolvedValue('mock tool result'),
  lastSearchArgs: null,
}))

import { chat } from './qwenChat'

const makeTextResponse = (content: string) => ({
  choices: [{ message: { role: 'assistant', content, tool_calls: null } }],
})

const makeToolResponse = (name: string, args: object) => ({
  choices: [{
    message: {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'tc1', function: { name, arguments: JSON.stringify(args) } }],
    },
  }],
})

describe('chat()', () => {
  beforeEach(() => mockCreate.mockReset())

  it('returns reply on text response', async () => {
    mockCreate.mockResolvedValueOnce(makeTextResponse('Hello!'))
    const result = await chat([{ role: 'user', content: 'Hi' }], 'en')
    expect(result.reply).toBe('Hello!')
  })

  it('handles tool call then text response', async () => {
    mockCreate
      .mockResolvedValueOnce(makeToolResponse('search_cars', { car_type: 'SUV' }))
      .mockResolvedValueOnce(makeTextResponse('Here are some SUVs.'))
    const result = await chat([{ role: 'user', content: 'Show me SUVs' }], 'en')
    expect(result.reply).toBe('Here are some SUVs.')
    expect(result.searchArgs).toEqual({ car_type: 'SUV', locale: 'en' })
  })

  it('tells the model to extract stated criteria before asking anything', async () => {
    mockCreate.mockResolvedValueOnce(makeTextResponse('Which model?'))
    await chat([{ role: 'user', content: 'BMW X5 2022 under $40k, just search' }], 'en')
    const system = mockCreate.mock.calls[0][0].messages[0]
    expect(system.role).toBe('system')
    expect(system.content).toMatch(/READ FIRST/)
    expect(system.content).toMatch(/Brand AND model/)
    expect(system.content).not.toMatch(/follow this strictly/)
  })

  it('stops after max iterations', async () => {
    // Always return tool calls — should stop at 6
    mockCreate.mockResolvedValue(makeToolResponse('search_cars', {}))
    const result = await chat([{ role: 'user', content: 'hi' }], 'en')
    expect(mockCreate).toHaveBeenCalledTimes(6)
    expect(result.reply).toBeTruthy()
  })
})
