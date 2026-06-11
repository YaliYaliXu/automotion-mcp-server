/**
 * Shared types for the external-search pipeline.
 *
 * ExtractedCar is the canonical in-memory shape produced by extraction (step 3)
 * and consumed by scoring (step 4), translation (step 5) and persistence (step 6).
 * Field names mirror the am_external_cars schema (V032) so persistence is a thin
 * mapping.
 */

export interface ExtractedCar {
  /** Dedupe key, "source:listingId" e.g. "guazi:123456". */
  externalCode: string
  /** Origin site, e.g. "guazi" | "dongchedi". */
  source: string
  /** Traceable link back to the original listing (v1 invariant). */
  sourceUrl: string

  make?: string
  model?: string
  /** Resolved dictionary ids, when make/model matched the local dictionary. */
  brandId?: number
  modelId?: number

  /** Original (usually Chinese) listing title. */
  name?: string
  /** Price in CNY as listed; null when not extractable (→ route to Support). */
  price?: number | null
  /** Mileage in km. */
  mileage?: number
  /** Model year (年款) — the value scoring matches on. */
  modelYear?: number
  /** Registration date (上牌) — display only, not scored. */
  registerDate?: string
  /** Engine displacement in litres. */
  displacement?: number
  transmission?: string
  drivetrain?: string
  powertrain?: string
  trim?: string

  provinceLabel?: string
  cityLabel?: string
  coverImage?: string
  images?: string[]

  /** md5 of normalised content; lets translation skip unchanged cars. */
  contentHash?: string
}

export type Bucket = 'exact' | 'close' | 'related'

export interface ScoreResult {
  /** 0–100 graded score over user-specified fields. */
  score: number
  bucket: Bucket
  /** Specified fields the listing did not state (drives "not stated" labels). */
  unstatedFields: string[]
  /** False when make/model hard-gate failed (→ collapsed "Related"). */
  gatePassed: boolean
}

/** An ExtractedCar paired with its score against the active SearchTarget. */
export interface ScoredCar extends ExtractedCar {
  scoring: ScoreResult
}
