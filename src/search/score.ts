import type { SearchTarget } from './searchTarget'
import type { ExtractedCar, ScoreResult, Bucket } from './types'

/**
 * Deterministic match scoring (no LLM in the loop).
 *
 * 1. Hard gate on make/model. A mismatch never ranks — it collapses to "Related".
 * 2. Weighted graded score over the fields the user actually specified:
 *      year 25 · displacement 20 · drivetrain 20 · powertrain 15 ·
 *      transmission 12 · trim 8 (fuzzy)
 *    Score is normalised to 0–100 over the specified weights only, so a user who
 *    only gives make+model+year is scored purely on year.
 * 3. A specified-but-unstated field scores half credit AND caps the car at
 *    "Close" with a "not stated" label, never "Exact".
 *
 * Buckets: Exact ≥ 85 · Close 60–85 · Related < 60 (or gate fail).
 *
 * Weights/thresholds are defaulted here but designed to be overridable from
 * am_sys_config later (see {@link ScoreWeights}).
 */

export interface ScoreWeights {
  year: number
  displacement: number
  drivetrain: number
  powertrain: number
  transmission: number
  trim: number
}

export const DEFAULT_WEIGHTS: ScoreWeights = {
  year: 25,
  displacement: 20,
  drivetrain: 20,
  powertrain: 15,
  transmission: 12,
  trim: 8,
}

export const DEFAULT_THRESHOLDS = { exact: 85, close: 60 }

/** Half credit for a specified field the listing didn't state. */
const UNSTATED_CREDIT = 0.5

/** Normalise a string for comparison: lowercase, alphanumeric only. */
function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9一-鿿]/g, '')
}

/** Loose containment match used for the make/model gate. */
function fuzzyContains(a?: string, b?: string): boolean {
  if (!a || !b) return false
  const na = norm(a)
  const nb = norm(b)
  if (!na || !nb) return false
  return na.includes(nb) || nb.includes(na)
}

/** Split into comparable tokens: latin words + individual CJK chars. */
function tokens(s: string): Set<string> {
  const lower = s.toLowerCase()
  const latin = lower.match(/[a-z0-9]+/g) || []
  const cjk = lower.match(/[一-鿿]/g) || []
  return new Set([...latin, ...cjk])
}

/** Token Jaccard similarity in [0,1] for fuzzy trim matching. */
function tokenSimilarity(a: string, b: string): number {
  const ta = tokens(a)
  const tb = tokens(b)
  if (ta.size === 0 || tb.size === 0) {
    // fall back to raw containment when tokenisation yields nothing useful
    return fuzzyContains(a, b) ? 1 : 0
  }
  let inter = 0
  for (const t of ta) if (tb.has(t)) inter++
  const union = ta.size + tb.size - inter
  return union === 0 ? 0 : inter / union
}

/**
 * Does the listing pass the make/model hard gate?
 * Prefers resolved dictionary ids; falls back to fuzzy string matching.
 */
function passesGate(target: SearchTarget, car: ExtractedCar): boolean {
  // Brand
  let brandOk: boolean
  if (target.brandId !== undefined && car.brandId !== undefined) {
    brandOk = target.brandId === car.brandId
  } else {
    brandOk = anyFuzzy([car.make, car.name], [target.make, target.makeZh, target.makeEn])
  }
  if (!brandOk) return false

  // Model (only gated when the user specified one)
  if (!target.model) return true
  if (target.modelId !== undefined && car.modelId !== undefined) {
    return target.modelId === car.modelId
  }
  return anyFuzzy([car.model, car.name], [target.model, target.modelZh, target.modelEn])
}

/** True when any car-side value fuzzy-matches any spelling of the target value. */
function anyFuzzy(carValues: (string | undefined)[], targetValues: (string | undefined)[]): boolean {
  return carValues.some((c) => targetValues.some((t) => fuzzyContains(c, t)))
}

type FieldOutcome = { earned: number; possible: number; unstated: boolean }

/** Score one exact-equality field (year, drivetrain, powertrain, transmission). */
function scoreEquality(
  specified: boolean,
  weight: number,
  matches: () => boolean,
  stated: boolean
): FieldOutcome {
  if (!specified) return { earned: 0, possible: 0, unstated: false }
  if (!stated) return { earned: weight * UNSTATED_CREDIT, possible: weight, unstated: true }
  return { earned: matches() ? weight : 0, possible: weight, unstated: false }
}

/**
 * Score a single extracted car against the active search target.
 */
export function scoreCar(
  target: SearchTarget,
  car: ExtractedCar,
  weights: ScoreWeights = DEFAULT_WEIGHTS,
  thresholds = DEFAULT_THRESHOLDS
): ScoreResult {
  if (!passesGate(target, car)) {
    return { score: 0, bucket: 'related', unstatedFields: [], gatePassed: false }
  }
  return gradeCar(target, car, weights, thresholds)
}

/**
 * Graded score only, without the make/model gate. For sources that already
 * enforced make/model by id (the local carstat mirror query), where a
 * string-level gate would wrongly reject e.g. "宝马" vs "BMW".
 */
export function gradeCar(
  target: SearchTarget,
  car: ExtractedCar,
  weights: ScoreWeights = DEFAULT_WEIGHTS,
  thresholds = DEFAULT_THRESHOLDS
): ScoreResult {
  const outcomes: Record<string, FieldOutcome> = {}

  outcomes.year = scoreEquality(
    target.year !== undefined,
    weights.year,
    () => car.modelYear === target.year,
    car.modelYear !== undefined
  )

  outcomes.displacement = scoreEquality(
    target.displacement !== undefined,
    weights.displacement,
    () => Math.abs((car.displacement ?? 0) - (target.displacement ?? 0)) < 0.05,
    car.displacement !== undefined
  )

  outcomes.drivetrain = scoreEquality(
    target.drivetrain !== undefined,
    weights.drivetrain,
    () => norm(car.drivetrain ?? '') === norm(target.drivetrain ?? ''),
    !!car.drivetrain
  )

  outcomes.powertrain = scoreEquality(
    target.powertrain !== undefined,
    weights.powertrain,
    () => norm(car.powertrain ?? '') === norm(target.powertrain ?? ''),
    !!car.powertrain
  )

  outcomes.transmission = scoreEquality(
    target.transmission !== undefined,
    weights.transmission,
    () => norm(car.transmission ?? '') === norm(target.transmission ?? ''),
    !!car.transmission
  )

  // Trim is graded by fuzzy similarity rather than exact equality.
  if (target.trim !== undefined) {
    if (!car.trim) {
      outcomes.trim = { earned: weights.trim * UNSTATED_CREDIT, possible: weights.trim, unstated: true }
    } else {
      outcomes.trim = {
        earned: weights.trim * tokenSimilarity(car.trim, target.trim),
        possible: weights.trim,
        unstated: false,
      }
    }
  } else {
    outcomes.trim = { earned: 0, possible: 0, unstated: false }
  }

  let earned = 0
  let possible = 0
  const unstatedFields: string[] = []
  for (const [field, o] of Object.entries(outcomes)) {
    earned += o.earned
    possible += o.possible
    if (o.unstated) unstatedFields.push(field)
  }

  // No graded fields specified beyond make/model → an exact match on what was asked.
  const score = possible === 0 ? 100 : Math.round((earned / possible) * 100)

  let bucket: Bucket
  if (score >= thresholds.exact) bucket = 'exact'
  else if (score >= thresholds.close) bucket = 'close'
  else bucket = 'related'

  // An unstated specified field can never be an "Exact" match.
  if (unstatedFields.length > 0 && bucket === 'exact') bucket = 'close'

  return { score, bucket, unstatedFields, gatePassed: true }
}
