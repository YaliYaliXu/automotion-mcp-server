import { scoreCar, gradeCar } from './score'
import type { SearchTarget } from './searchTarget'
import type { ExtractedCar } from './types'

const baseTarget = (over: Partial<SearchTarget> = {}): SearchTarget => ({
  make: 'Toyota', model: 'Camry', locale: 'en', ...over,
})

const baseCar = (over: Partial<ExtractedCar> = {}): ExtractedCar => ({
  externalCode: 'guazi:1', source: 'guazi', sourceUrl: 'https://en.guazi.com/1',
  make: 'Toyota', model: 'Camry', ...over,
})

describe('scoreCar — hard gate', () => {
  it('fails the gate on wrong make (collapses to Related)', () => {
    const r = scoreCar(baseTarget(), baseCar({ make: 'Honda', model: 'Accord', name: 'Honda Accord' }))
    expect(r.gatePassed).toBe(false)
    expect(r.bucket).toBe('related')
    expect(r.score).toBe(0)
  })

  it('fails the gate on wrong model', () => {
    const r = scoreCar(baseTarget(), baseCar({ model: 'Corolla', name: 'Toyota Corolla' }))
    expect(r.gatePassed).toBe(false)
  })

  it('passes the gate via resolved dictionary ids', () => {
    const r = scoreCar(
      baseTarget({ brandId: 7, modelId: 42 }),
      baseCar({ make: '丰田', model: '凯美瑞', brandId: 7, modelId: 42 })
    )
    expect(r.gatePassed).toBe(true)
  })

  it('passes the gate by fuzzy match against the listing name', () => {
    const r = scoreCar(
      baseTarget({ make: 'Toyota', model: 'Wildlander' }),
      baseCar({ make: undefined, model: undefined, name: 'Toyota Wildlander 2.0L CVT 4WD' })
    )
    expect(r.gatePassed).toBe(true)
  })
})

describe('scoreCar — gate across spellings', () => {
  it('passes when the listing uses the Chinese name of an English query', () => {
    const r = scoreCar(
      baseTarget({ make: 'BMW', model: 'X5', makeZh: '宝马' }),
      baseCar({ make: '宝马', model: 'X5', name: '宝马X5 2022款 3.0T' })
    )
    expect(r.gatePassed).toBe(true)
  })

  it('passes when the listing uses the English name of a Chinese query', () => {
    const r = scoreCar(
      baseTarget({ make: '丰田', model: '威兰达', makeEn: 'Toyota', modelEn: 'Wildlander' }),
      baseCar({ make: 'Toyota', model: 'Wildlander' })
    )
    expect(r.gatePassed).toBe(true)
  })
})

describe('gradeCar', () => {
  it('grades without the make/model gate', () => {
    const r = gradeCar(baseTarget({ make: '丰田', model: '凯美瑞', year: 2022 }), baseCar({ modelYear: 2022 }))
    expect(r).toMatchObject({ gatePassed: true, score: 100, bucket: 'exact' })
  })
})

describe('scoreCar — grading', () => {
  it('returns 100/exact when only make+model are specified and gate passes', () => {
    const r = scoreCar(baseTarget(), baseCar())
    expect(r.score).toBe(100)
    expect(r.bucket).toBe('exact')
    expect(r.unstatedFields).toEqual([])
  })

  it('gives full credit for a matching year', () => {
    const r = scoreCar(baseTarget({ year: 2022 }), baseCar({ modelYear: 2022 }))
    expect(r.score).toBe(100)
    expect(r.bucket).toBe('exact')
  })

  it('gives zero credit for a mismatched year', () => {
    const r = scoreCar(baseTarget({ year: 2022 }), baseCar({ modelYear: 2018 }))
    expect(r.score).toBe(0)
    expect(r.bucket).toBe('related')
  })

  it('matches displacement within tolerance', () => {
    const r = scoreCar(baseTarget({ displacement: 2.0 }), baseCar({ displacement: 2.0 }))
    expect(r.score).toBe(100)
  })

  it('normalises drivetrain casing/format when matching', () => {
    const r = scoreCar(baseTarget({ drivetrain: '4WD' }), baseCar({ drivetrain: '4wd' }))
    expect(r.score).toBe(100)
  })
})

describe('scoreCar — unstated specified fields', () => {
  it('gives half credit and caps at Close when a specified field is unstated', () => {
    // year matches (25); powertrain specified but unstated → 15*0.5=7.5.
    // (25+7.5)/40 = 81 → would be Close by score, and the unstated cap forbids Exact.
    const r = scoreCar(
      baseTarget({ year: 2022, powertrain: 'gasoline' }),
      baseCar({ modelYear: 2022, powertrain: undefined })
    )
    expect(r.unstatedFields).toContain('powertrain')
    expect(r.bucket).toBe('close')
  })

  it('never reports Exact when a high-scoring car has an unstated field', () => {
    // year matches (full credit) but drivetrain is specified-yet-unstated.
    // year 25 + drivetrain 20*0.5=10 → 35/45 = 78 → Close, and the unstated cap holds.
    const r = scoreCar(
      baseTarget({ year: 2022, drivetrain: '4WD' }),
      baseCar({ modelYear: 2022, drivetrain: undefined })
    )
    expect(r.unstatedFields).toContain('drivetrain')
    expect(r.bucket).not.toBe('exact')
  })
})

describe('scoreCar — fuzzy trim', () => {
  it('grades trim by token similarity', () => {
    const full = scoreCar(baseTarget({ trim: 'Luxury Plus Edition' }), baseCar({ trim: 'Luxury Plus Edition' }))
    const partial = scoreCar(baseTarget({ trim: 'Luxury Plus Edition' }), baseCar({ trim: 'Luxury Edition' }))
    const none = scoreCar(baseTarget({ trim: 'Luxury Plus Edition' }), baseCar({ trim: 'Sport Base' }))
    expect(full.score).toBe(100)
    expect(partial.score).toBeGreaterThan(none.score)
    expect(partial.score).toBeLessThan(100)
  })
})

describe('scoreCar — bucket thresholds', () => {
  it('lands in Close between 60 and 85', () => {
    // year match (25) + powertrain mismatch (0) → 25/40 = 63 → Close
    const r = scoreCar(
      baseTarget({ year: 2022, powertrain: 'gasoline' }),
      baseCar({ modelYear: 2022, powertrain: 'hybrid' })
    )
    expect(r.score).toBeGreaterThanOrEqual(60)
    expect(r.score).toBeLessThan(85)
    expect(r.bucket).toBe('close')
  })
})
