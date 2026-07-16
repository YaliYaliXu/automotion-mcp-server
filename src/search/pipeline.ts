import { createHash } from 'crypto'
import OpenAI from 'openai'
import { parseSearchTarget, type SearchTarget } from './searchTarget'
import { searchListings, type ListingHit } from './tavily'
import { searchCarstat } from './carstat'
import { fetchPage, extractCar } from './extract'
import { scoreCar } from './score'
import { translateCar, type CarTranslation } from '../translate/deepseek'
import { fetchGlossary } from '../translate/glossaryClient'
import type { ExtractedCar, ScoreResult } from './types'
import {
  getCache,
  putCache,
  persistCars,
  type CarToPersist,
  type ResultCode,
  type ExternalCarView,
} from '../backend/persistClient'

/**
 * Step 7 of the external-search pipeline: the orchestrator.
 *
 * Chains the whole flow into one call:
 *   parse (1) → cache lookup (6) → search (2) → fetch+extract (3) → score (4)
 *   → translate (5) → persist + cache (6)
 *
 * Returns a normalized {@link CarCard}[] the chat layer renders directly, so
 * step 8/9 stays a thin wrapper. When make/model are missing the pipeline does
 * NOT search — it returns `need_more_info` with the next slot to ask for.
 */

/** How many cars to display per search (final result-set cap). */
const MAX_LISTINGS = 8

/**
 * How many raw carstat cars to pull before scoring. carstat returns 51 rows
 * per page for a free-text query and ranks by its own relevance; for a query
 * like "BMW X5" the top 8 are almost entirely other BMW models (3er/5er/X1),
 * with real X5s at positions 20-50. Fetching the full page and gating in-app
 * is the only way to surface the specific model the user asked for.
 */
const CARSTAT_FETCH_LIMIT = 50

/** A render-ready car for the chat UI, locale-resolved and scored. */
export interface CarCard {
  externalCode: string
  source: string
  sourceUrl: string
  /** Localized when a translation exists, else the original (Chinese) value. */
  name?: string
  /** CNY as listed; null when not extractable → card shows a Support CTA. */
  price: number | null
  mileage?: number
  modelYear?: number
  registerDate?: string
  displacement?: number
  transmission?: string
  drivetrain?: string
  powertrain?: string
  trim?: string
  province?: string
  city?: string
  coverImage?: string
  images?: string[]
  score: number
  bucket: string
  /** Specified fields the listing didn't state (drives "not stated" labels). */
  unstatedFields?: string[]
}

export type PipelineStatus = 'ok' | 'need_more_info' | 'no_results'

export interface PipelineResult {
  status: PipelineStatus
  target: SearchTarget
  /** Present when status is `need_more_info`: priority-ordered empty slots. */
  missingSlots?: string[]
  cars: CarCard[]
  /** True when the result set was served from the backend cache. */
  fromCache: boolean
}

export interface PipelineOptions {
  /** Chat model for parse/extract (translation is always DeepSeek). */
  model?: string
  /** Max listings to fetch+extract (defaults to {@link MAX_LISTINGS}). */
  maxListings?: number
  /** Skip the cache read (always run live). */
  skipCache?: boolean
}

/** Stable SHA-256 over the resolved target + locale — the cache key. */
export function computeQueryHash(target: SearchTarget): string {
  const key = {
    make: target.make ?? null,
    model: target.model ?? null,
    brandId: target.brandId ?? null,
    modelId: target.modelId ?? null,
    year: target.year ?? null,
    displacement: target.displacement ?? null,
    transmission: target.transmission ?? null,
    drivetrain: target.drivetrain ?? null,
    powertrain: target.powertrain ?? null,
    trim: target.trim ?? null,
    priceMin: target.priceMin ?? null,
    priceMax: target.priceMax ?? null,
    mileageMax: target.mileageMax ?? null,
    location: target.location ?? null,
    locale: target.locale,
  }
  return createHash('sha256').update(JSON.stringify(key)).digest('hex')
}

/** Build a render card from a freshly scored + translated car. */
function cardFromScored(
  car: ExtractedCar,
  scoring: ScoreResult,
  t?: CarTranslation
): CarCard {
  return {
    externalCode: car.externalCode,
    source: car.source,
    sourceUrl: car.sourceUrl,
    name: t?.name ?? car.name,
    price: car.price ?? null,
    mileage: car.mileage,
    modelYear: car.modelYear,
    registerDate: car.registerDate,
    displacement: car.displacement,
    transmission: t?.transmissionLabel ?? car.transmission,
    drivetrain: t?.drivetrainLabel ?? car.drivetrain,
    powertrain: t?.powertrainLabel ?? car.powertrain,
    trim: t?.trimLabel ?? car.trim,
    province: t?.provinceLabel ?? car.provinceLabel,
    city: t?.cityLabel ?? car.cityLabel,
    coverImage: car.coverImage,
    images: car.images,
    score: scoring.score,
    bucket: scoring.bucket,
    unstatedFields: scoring.unstatedFields.length ? scoring.unstatedFields : undefined,
  }
}

/** Parse the images JSON column (stored as a string by the backend). */
function parseImages(images?: string): string[] | undefined {
  if (!images) return undefined
  try {
    const arr = JSON.parse(images)
    return Array.isArray(arr) ? arr.filter((u): u is string => typeof u === 'string') : undefined
  } catch {
    return undefined
  }
}

/** Build a render card from a cached backend view. */
function cardFromView(view: ExternalCarView): CarCard {
  const car = view.car
  const t = view.translation
  return {
    externalCode: car.externalCode,
    source: car.source ?? '',
    sourceUrl: car.sourceUrl ?? '',
    name: t?.name ?? car.name,
    price: car.price ?? null,
    mileage: car.mileage,
    modelYear: car.modelYear,
    registerDate: car.registerDate,
    displacement: car.displacement,
    transmission: t?.transmissionLabel ?? car.transmissionCode,
    drivetrain: t?.drivetrainLabel ?? car.drivetrainCode,
    powertrain: t?.powertrainLabel ?? car.powertrainCode,
    trim: t?.trimLabel ?? car.trimText,
    province: t?.provinceLabel ?? car.provinceLabel,
    city: t?.cityLabel ?? car.cityLabel,
    coverImage: car.coverImage,
    images: parseImages(car.images),
    score: view.score ?? 0,
    bucket: view.bucket ?? 'related',
  }
}

/** Fetch + extract one listing; resolves to null on any per-listing failure. */
async function extractOne(
  hit: ListingHit,
  locale: string,
  model?: string
): Promise<ExtractedCar | null> {
  try {
    const html = await fetchPage(hit.url)
    return await extractCar(hit, html, locale, model)
  } catch {
    return null // a single bad page never sinks the whole search
  }
}

/**
 * Run the full external-search pipeline for a conversation.
 *
 * @param messages full chat history (the parser reads the latest intent)
 * @param locale   target locale for translation + rendering
 */
export async function runExternalSearch(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  locale: string,
  opts: PipelineOptions = {}
): Promise<PipelineResult> {
  const { model, maxListings = MAX_LISTINGS, skipCache = false } = opts

  // 1. Parse the conversation into a structured, dictionary-resolved target.
  const parsed = await parseSearchTarget(messages, locale, model)
  const target = parsed.target

  // Not enough to search yet → tell the chat layer which slot to ask for.
  if (!parsed.ready) {
    return { status: 'need_more_info', target, missingSlots: parsed.missingSlots, cars: [], fromCache: false }
  }

  // 6. Cache lookup (resolved target + locale).
  const queryHash = computeQueryHash(target)
  if (!skipCache) {
    const cached = await getCache(queryHash, locale)
    if (cached && cached.cars.length > 0) {
      return { status: 'ok', target, cars: cached.cars.map(cardFromView), fromCache: true }
    }
  }

  // 2. Fetch cars from carstat.dev — the ONLY external source during this
  //    diagnostic phase. Tavily fallback is temporarily disabled so we can
  //    see standalone whether carstat is producing results (its silent
  //    success previously left "no cars from web" indistinguishable from
  //    "Tavily kicked in and returned nothing"). Fallback will be restored
  //    once carstat is verified working in prod.
  console.log('[pipeline] runExternalSearch', {
    make: target.make, model: target.model, locale,
    hasCarstatKey: !!process.env.CARSTAT_API_KEY,
  })

  if (!process.env.CARSTAT_API_KEY) {
    console.warn('[carstat] CARSTAT_API_KEY not set — external search disabled')
    return { status: 'no_results', target, cars: [], fromCache: false }
  }

  // NOTE: carstat's /search is a full-text query (only `query=` filters —
  // brands[]/models[] silently no-op). For "BMW X5" it returns 51 BMWs ranked
  // by carstat's own relevance, with real X5s often deep in the list (positions
  // 20-50). We fetch the whole page and let scoreCar's make/model gate pick
  // the real X5s — otherwise truncating at fetch drops them.
  let cars: ExtractedCar[]
  try {
    cars = await searchCarstat(target, { maxResults: CARSTAT_FETCH_LIMIT })
    console.log(`[carstat] returned ${cars.length} cars for query "${target.make ?? ''} ${target.model ?? ''}"`)
  } catch (err) {
    console.error('[carstat] search failed:', err)
    return { status: 'no_results', target, cars: [], fromCache: false }
  }

  if (cars.length === 0) {
    console.log('[carstat] no results, returning no_results')
    return { status: 'no_results', target, cars: [], fromCache: false }
  }

  // carstat titles are pre-localized (title[locale]) and enum fields normalized,
  // so no DeepSeek translation is needed downstream.
  const needsTranslation = false

  // 4. Deterministic scoring, ranked best-first. Drop cars that fail the
  //    make/model hard gate (e.g. a Benz surfacing for a BMW query) so the
  //    user never sees off-brand results — even labeled "Related".
  const scoredAll = cars
    .map((car) => ({ car, scoring: scoreCar(target, car) }))
    .filter(({ scoring }) => scoring.gatePassed)
    .sort((a, b) => b.scoring.score - a.scoring.score)
  console.log(`[carstat] ${scoredAll.length}/${cars.length} passed make/model gate`)
  if (scoredAll.length === 0) {
    return { status: 'no_results', target, cars: [], fromCache: false }
  }
  // Truncate for display AFTER scoring, so real matches deep in carstat's
  // relevance ranking still make it into the final N.
  const scored = scoredAll.slice(0, maxListings)

  // 5. Translate each car into the requested locale (DeepSeek) — ONLY for
  //    Tavily-extracted cars whose title is raw Chinese HTML text. carstat
  //    already ships title[locale] so its cars need no LLM translation.
  let translations: (CarTranslation | undefined)[] = new Array(scored.length).fill(undefined)
  if (needsTranslation) {
    const glossary = await fetchGlossary(locale)
    translations = await Promise.all(
      scored.map(async ({ car }) => {
        try {
          const map = await translateCar(car, [locale], model, glossary)
          return map[locale]
        } catch {
          return undefined // fall back to original values on translation failure
        }
      })
    )
  }

  // 6. Persist cars (+ translations) and cache the ranked result set.
  const toPersist: CarToPersist[] = scored.map(({ car }, i) => ({
    ...car,
    rawJson: car,
    translations: translations[i] ? { [locale]: translations[i] as CarTranslation } : undefined,
  }))
  const resultCodes: ResultCode[] = scored.map(({ car, scoring }) => ({
    externalCode: car.externalCode,
    score: scoring.score,
    bucket: scoring.bucket,
  }))

  try {
    await persistCars(toPersist)
    await putCache({ queryHash, locale, normalizedTarget: target, resultCodes })
  } catch {
    // Persistence/caching failures must not block returning results to the user.
  }

  const cards = scored.map(({ car, scoring }, i) => cardFromScored(car, scoring, translations[i]))
  return { status: 'ok', target, cars: cards, fromCache: false }
}
