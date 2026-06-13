const mockCreate = jest.fn()

jest.mock('openai', () =>
  jest.fn().mockImplementation(() => ({
    chat: { completions: { create: mockCreate } },
  }))
)

import { translateCar, needsTranslation, SUPPORTED_LOCALES } from './deepseek'
import type { ExtractedCar } from '../search/types'

const car = (over: Partial<ExtractedCar> = {}): ExtractedCar => ({
  externalCode: 'guazi:1', source: 'guazi', sourceUrl: 'https://en.guazi.com/car/1',
  name: '丰田 威兰达 2022款 2.0L CVT 四驱 豪华版', trim: '豪华版',
  transmission: 'CVT', drivetrain: '4WD', powertrain: 'gasoline',
  provinceLabel: '上海', cityLabel: '上海', contentHash: 'hash-v1', ...over,
})

const makeTranslations = (rows: object[]) => ({
  choices: [{
    message: {
      role: 'assistant', content: null,
      tool_calls: [{ id: 'tc1', function: { name: 'set_translations', arguments: JSON.stringify({ translations: rows }) } }],
    },
  }],
})

describe('needsTranslation', () => {
  it('is true when there is no stored hash', () => {
    expect(needsTranslation(car(), undefined)).toBe(true)
  })
  it('is true when the stored hash differs', () => {
    expect(needsTranslation(car({ contentHash: 'hash-v2' }), 'hash-v1')).toBe(true)
  })
  it('is false when the stored hash matches', () => {
    expect(needsTranslation(car({ contentHash: 'hash-v1' }), 'hash-v1')).toBe(false)
  })
})

describe('translateCar', () => {
  beforeEach(() => mockCreate.mockReset())

  it('returns a locale-keyed map of translations', async () => {
    mockCreate.mockResolvedValueOnce(makeTranslations([
      { locale: 'en', name: 'Toyota Wildlander 2022 2.0L CVT 4WD Luxury', trim_label: 'Luxury',
        transmission_label: 'CVT', drivetrain_label: 'Four-wheel drive', powertrain_label: 'Gasoline',
        province_label: 'Shanghai', city_label: 'Shanghai' },
      { locale: 'fr', name: 'Toyota Wildlander 2022 2.0L CVT 4 roues motrices Luxe', trim_label: 'Luxe',
        transmission_label: 'CVT', drivetrain_label: 'Quatre roues motrices', powertrain_label: 'Essence',
        province_label: 'Shanghai', city_label: 'Shanghai' },
    ]))
    const out = await translateCar(car(), ['en', 'fr'])
    expect(Object.keys(out).sort()).toEqual(['en', 'fr'])
    expect(out.en).toMatchObject({
      name: 'Toyota Wildlander 2022 2.0L CVT 4WD Luxury', trimLabel: 'Luxury',
      drivetrainLabel: 'Four-wheel drive', powertrainLabel: 'Gasoline', cityLabel: 'Shanghai',
    })
    expect(out.fr.drivetrainLabel).toBe('Quatre roues motrices')
  })

  it('defaults to all supported locales', async () => {
    mockCreate.mockResolvedValueOnce(makeTranslations(
      SUPPORTED_LOCALES.map((l) => ({ locale: l, name: `name-${l}` }))
    ))
    const out = await translateCar(car())
    expect(Object.keys(out).sort()).toEqual([...SUPPORTED_LOCALES].sort())
  })

  it('always uses the DeepSeek provider', async () => {
    mockCreate.mockResolvedValueOnce(makeTranslations([{ locale: 'en', name: 'x' }]))
    // Even if a different chat model is passed, translation pins to DeepSeek.
    await translateCar(car(), ['en'], 'qwen')
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ model: 'deepseek-chat' }))
  })

  it('ignores locales not requested', async () => {
    mockCreate.mockResolvedValueOnce(makeTranslations([
      { locale: 'en', name: 'a' }, { locale: 'de', name: 'b' },
    ]))
    const out = await translateCar(car(), ['en'])
    expect(Object.keys(out)).toEqual(['en'])
  })

  it('skips the LLM call entirely when there is nothing to translate', async () => {
    const empty = car({ name: undefined, trim: undefined, transmission: undefined,
      drivetrain: undefined, powertrain: undefined, provinceLabel: undefined, cityLabel: undefined })
    const out = await translateCar(empty, ['en'])
    expect(out).toEqual({})
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('returns empty on malformed tool arguments', async () => {
    mockCreate.mockResolvedValueOnce({
      choices: [{ message: { role: 'assistant', content: null,
        tool_calls: [{ id: 'tc1', function: { name: 'set_translations', arguments: '{bad' } }] } }],
    })
    const out = await translateCar(car(), ['en'])
    expect(out).toEqual({})
  })

  it('injects only glossary terms present in the source text', async () => {
    mockCreate.mockResolvedValueOnce(makeTranslations([{ locale: 'en', name: 'x' }]))
    const glossary = {
      豪华版: 'Luxury Edition', // present in source name/trim → injected
      自动挡: 'Automatic',       // absent from source → not injected
    }
    await translateCar(car(), ['en'], undefined, glossary)
    const prompt = mockCreate.mock.calls[0][0].messages[1].content as string
    expect(prompt).toContain('豪华版 → Luxury Edition')
    expect(prompt).not.toContain('自动挡')
  })

  it('omits the glossary block when no terms match', async () => {
    mockCreate.mockResolvedValueOnce(makeTranslations([{ locale: 'en', name: 'x' }]))
    await translateCar(car(), ['en'], undefined, { 自动挡: 'Automatic' })
    const prompt = mockCreate.mock.calls[0][0].messages[1].content as string
    expect(prompt).not.toContain('Authoritative glossary')
  })
})
