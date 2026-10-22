import { createHash } from 'crypto'
import OpenAI from 'openai'
import { parseSearchTarget, type SearchTarget } from './searchTarget'
import { searchListings, type ListingHit } from './tavily'
import { searchCarstat } from './carstat'
import { extractListings } from './listingExtract'
import { scoreCar, gradeCar } from './score'
import { searchMirror, type MirrorCar } from '../db/carstatMirror'
import { EXCHANGE_RATE } from '../db/carQueries'
import { translateCarsBatch, type CarTranslation } from '../translate/deepseek'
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
 * The AI-search orchestrator, in two tiers:
 *
 * 1. Local ({@link runExternalSearch}, returned with the /chat reply): parse the
 *    conversation → query the backend's carstat mirror (am_carstat_cars:
 *    dongchedi, che168, SeekAuto) by indexed brand/model ids → deterministic
 *    grading. No per-car LLM or network calls, so it's fast and precise. The
 *    live carstat API is only a fallback when the mirror can't answer.
 * 2. Web ({@link runWebSearch}, /chat/web): Tavily over marketplaces NOT in
 *    the mirror (iautos, 58, renrenche, taoche, ...) → one LLM call per result
 *    page extracts the cars listed on it → gate + score → translate → persist
 *    + cache. Slow, so the frontend fetches it after rendering tier 1.
 *
 * When make/model are missing the pipeline does NOT search — it returns
 * `need_more_info` with the next slot to ask for.
 */

export type SearchTier = 'local' | 'web'

/** A render-ready car for the chat UI, locale-resolved and scored. */
export interface CarCard {
  externalCode: string
  /** Which tier produced the card: the local carstat mirror or the open web. */
  tier: SearchTier
  /** In-app car code ("CS-<carstat_id>") for local-tier cars; opens our own detail page. */
  carCode?: string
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
  /** Skip the cache read (always run live). */
  skipCache?: boolean
}

function envInt(name: string, fallback: number): number {
  const n = parseInt(process.env[name] || '', 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

/** Max local-tier cards per search (the mirror holds thousands for popular models). */
const localLimit = () => envInt('AI_LOCAL_RESULT_LIMIT', 200)

/** Max web pages to extract per search (each costs one LLM call). */
const webMaxPages = () => envInt('WEB_SEARCH_MAX_PAGES', 6)

/** Max web-tier cards per search (each costs one DeepSeek translation call). */
const webResultLimit = () => envInt('WEB_RESULT_LIMIT', 24)

/**
 * The user's hard limits (price in USD, mileage in km) for web cars. Cars
 * that don't state the value are kept; the mirror applies these in SQL.
 */
function withinLimits(target: SearchTarget, car: ExtractedCar): boolean {
  const usd = car.price != null ? car.price / EXCHANGE_RATE : undefined
  if (usd !== undefined && target.priceMax !== undefined && usd > target.priceMax) return false
  if (usd !== undefined && target.priceMin !== undefined && usd < target.priceMin) return false
  if (car.mileage !== undefined && target.mileageMax !== undefined && car.mileage > target.mileageMax) return false
  return true
}

/** The web tier is on unless explicitly disabled, and needs a Tavily key. */
export function webSearchEnabled(): boolean {
  return process.env.EXTERNAL_SEARCH_ENABLED !== 'false' && !!process.env.TAVILY_API_KEY
}

/** Stable SHA-256 over the resolved target + locale (+ tier) — the cache key. */
export function computeQueryHash(target: SearchTarget, tier: SearchTier = 'web'): string {
  const key = {
    tier,
    make: target.make ?? null,
    model: target.model ?? null,
    brandId: target.brandId ?? null,
    modelId: target.modelId ?? null,
    year: target.year ?? null,
    displacement: target.displacement ?? null,
    transmission: target.transmission ?? null,
    drivetrain: target.drivetrain ?? null,
    powertrain: target.powertrain ?? null,
    bodyType: target.bodyType ?? null,
    trim: target.trim ?? null,
    priceMin: target.priceMin ?? null,
    priceMax: target.priceMax ?? null,
    mileageMax: target.mileageMax ?? null,
    location: target.location ?? null,
    locale: target.locale,
  }
  return createHash('sha256').update(JSON.stringify(key)).digest('hex')
}

/** Build a render card from a freshly scored (+ translated) car. */
function cardFromScored(
  car: ExtractedCar & { carCode?: string },
  scoring: ScoreResult,
  tier: SearchTier,
  t?: CarTranslation
): CarCard {
  return {
    externalCode: car.externalCode,
    tier,
    carCode: car.carCode,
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

/** Build a render card from a cached (web-tier) backend view. */
function cardFromView(view: ExternalCarView): CarCard {
  const car = view.car
  const t = view.translation
  return {
    externalCode: car.externalCode,
    tier: 'web',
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

/** Rank best-first; equal scores keep the source's order (mirror: freshest first). */
function byScore<T extends { scoring: ScoreResult }>(a: T, b: T): number {
  return b.scoring.score - a.scoring.score
}

/**
 * Live carstat API, used only when the mirror can't answer (brand has no
 * carstat mapping, or the mirror query failed / came back empty).
 */
async function searchCarstatLive(target: SearchTarget): Promise<CarCard[]> {
  if (!process.env.CARSTAT_API_KEY) return []
  let cars: ExtractedCar[]
  try {
    cars = await searchCarstat(target)
  } catch (err) {
    console.error('[carstat] live search failed:', err)
    return []
  }
  // carstat's /search is full-text only, so off-brand cars come back too —
  // the make/model gate drops them.
  return cars
    .map((car) => ({ car, scoring: scoreCar(target, car) }))
    .filter(({ scoring }) => scoring.gatePassed)
    .sort(byScore)
    .map(({ car, scoring }) => cardFromScored(car, scoring, 'local'))
}

/**
 * Tier 1: the local carstat mirror. The SQL already enforces brand/model by
 * id and price/mileage limits, so cars are graded without the string gate.
 */
export async function runLocalSearch(target: SearchTarget): Promise<CarCard[]> {
  const started = Date.now()
  let mirror: MirrorCar[] | null = null
  try {
    mirror = await searchMirror(target, localLimit())
  } catch (err) {
    console.error('[local] mirror query failed:', err)
  }
  console.log('[local] mirror search', {
    make: target.make, model: target.model, resolved: mirror !== null,
    cars: mirror?.length ?? 0, ms: Date.now() - started,
  })

  if (mirror && mirror.length > 0) {
    return mirror
      .map((car) => ({ car, scoring: gradeCar(target, car) }))
      .sort(byScore)
      .map(({ car, scoring }) => cardFromScored(car, scoring, 'local'))
  }

  const live = await searchCarstatLive(target)
  if (live.length > 0) console.log(`[local] mirror empty, live carstat returned ${live.length}`)
  return live
}

/**
 * Run tier 1 for a conversation: parse the latest intent, then search the
 * local mirror. The web tier is separate ({@link runWebSearch}).
 *
 * @param messages full chat history (the parser reads the latest intent)
 * @param locale   target locale for rendering
 */
export async function runExternalSearch(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  locale: string,
  opts: PipelineOptions = {}
): Promise<PipelineResult> {
  const parsed = await parseSearchTarget(messages, locale, opts.model)
  const target = parsed.target

  if (!parsed.ready) {
    return { status: 'need_more_info', target, missingSlots: parsed.missingSlots, cars: [], fromCache: false }
  }

  const cars = await runLocalSearch(target)
  return { status: cars.length > 0 ? 'ok' : 'no_results', target, cars, fromCache: false }
}

/**
 * Tier 2: open-web search over marketplaces the mirror doesn't cover.
 * Takes the already-parsed target from tier 1 so it doesn't re-run the parser.
 */
export async function runWebSearch(target: SearchTarget, opts: PipelineOptions = {}): Promise<PipelineResult> {
  const { model, skipCache = false } = opts
  const locale = target.locale
  const empty: PipelineResult = { status: 'no_results', target, cars: [], fromCache: false }
  if (!webSearchEnabled()) return empty

  const queryHash = computeQueryHash(target, 'web')
  if (!skipCache) {
    try {
      const cached = await getCache(queryHash, locale)
      if (cached && cached.cars.length > 0) {
        return { status: 'ok', target, cars: cached.cars.map(cardFromView), fromCache: true }
      }
    } catch (err) {
      console.error('[web] cache read failed:', err)
    }
  }

  const started = Date.now()
  let hits: ListingHit[]
  try {
    hits = await searchListings(target, { maxResults: webMaxPages(), includeRawContent: true })
  } catch (err) {
    console.error('[web] Tavily search failed:', err)
    return empty
  }

  const perPage = await Promise.all(
    hits.map((h) =>
      extractListings(h, target, model).catch((err) => {
        console.error('[web] extraction failed for', h.url, err)
        return [] as ExtractedCar[]
      })
    )
  )
  const byCode = new Map<string, ExtractedCar>()
  for (const car of perPage.flat()) if (!byCode.has(car.externalCode)) byCode.set(car.externalCode, car)
  const extracted = [...byCode.values()]

  const scored = extracted
    .map((car) => ({ car, scoring: scoreCar(target, car) }))
    .filter(({ car, scoring }) => scoring.gatePassed && withinLimits(target, car))
    .sort(byScore)
    .slice(0, webResultLimit())
  console.log('[web] search', {
    make: target.make, model: target.model, pages: hits.length,
    extracted: extracted.length, kept: scored.length, ms: Date.now() - started,
  })
  if (scored.length === 0) return empty

  // Web listings are raw Chinese page text; translate for other locales.
  let translations: (CarTranslation | undefined)[] = new Array(scored.length).fill(undefined)
  if (locale !== 'zh') {
    const glossary = await fetchGlossary(locale).catch(() => ({}))
    translations = await translateCarsBatch(scored.map(({ car }) => car), locale, glossary)
  }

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

  const cards = scored.map(({ car, scoring }, i) => cardFromScored(car, scoring, 'web', translations[i]))
  return { status: 'ok', target, cars: cards, fromCache: false }
}
