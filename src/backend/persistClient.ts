import type { ExtractedCar, Bucket } from '../search/types'
import type { CarTranslation } from '../translate/deepseek'

/**
 * Step 6 of the external-search pipeline: persist + cache via the Java backend.
 *
 * The Java backend is the SOLE database writer. This thin REST client maps the
 * in-memory pipeline shapes onto the backend's internal API and never touches
 * MySQL directly:
 *
 *   POST {BASE}/internal/external-search/cars   — upsert extracted+translated cars
 *   POST {BASE}/internal/external-search/cache  — upsert a ranked result set (TTL)
 *   GET  {BASE}/internal/external-search/cache   — read a live cache hit
 *
 * Auth: when INTERNAL_API_KEY is set, every request carries it as the
 * `X-Internal-Token` header (the backend compares it to its own
 * INTERNAL_API_KEY). When unset, the header is omitted (backend guard is
 * disabled in local dev).
 */

/** Default backend base URL (Spring context-path is `/api`). */
const DEFAULT_BASE_URL = 'http://localhost:8080/api'

const INTERNAL_TOKEN_HEADER = 'X-Internal-Token'

/** An extracted car plus its per-locale translations, ready to persist. */
export interface CarToPersist extends ExtractedCar {
  /** locale → translation (maps to am_external_cars_translations). */
  translations?: Record<string, CarTranslation>
  /** Full extraction output, stored verbatim as a reprocessing safety net. */
  rawJson?: unknown
}

/** One entry of a ranked, cached result set. */
export interface ResultCode {
  externalCode: string
  score: number
  bucket: Bucket
}

export interface CachePutRequest {
  queryHash: string
  locale: string
  /** Resolved SearchTarget, stored for debugging / chip display. */
  normalizedTarget?: unknown
  resultCodes: ResultCode[]
  /** Cache lifetime in hours; backend defaults to 12 when omitted. */
  ttlHours?: number
}

/** Mirrors the backend AmExternalCar entity (camelCase JSON). */
export interface ExternalCar {
  id?: number
  externalCode: string
  source?: string
  sourceUrl?: string
  brandId?: number
  seriesId?: number
  modelId?: number
  name?: string
  price?: number | null
  mileage?: number
  modelYear?: number
  registerDate?: string
  displacement?: number
  transmissionCode?: string
  drivetrainCode?: string
  powertrainCode?: string
  trimText?: string
  provinceLabel?: string
  cityLabel?: string
  coverImage?: string
  /** JSON array of image URLs, as stored (string column). */
  images?: string
  status?: string
}

/** Mirrors the backend CarTranslationDTO. */
export interface ExternalCarTranslation {
  name?: string
  trimLabel?: string
  transmissionLabel?: string
  drivetrainLabel?: string
  powertrainLabel?: string
  provinceLabel?: string
  cityLabel?: string
  colorLabel?: string
}

/** One resolved, locale-rendered car from a cache hit (backend ExternalCarView). */
export interface ExternalCarView {
  car: ExternalCar
  translation?: ExternalCarTranslation
  score?: number
  bucket?: string
}

/** A cache hit (backend CachedSearchResult). */
export interface CachedSearchResult {
  queryHash: string
  locale: string
  normalizedTarget?: unknown
  hitCount?: number
  cars: ExternalCarView[]
}

/** The backend's uniform response envelope (ApiResponse<T>). */
interface ApiResponse<T> {
  code: number
  message: string
  data?: T
  timestamp?: string
}

export class BackendError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
    this.name = 'BackendError'
  }
}

function baseUrl(): string {
  return (process.env.BACKEND_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '')
}

function headers(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' }
  const token = process.env.INTERNAL_API_KEY
  if (token) h[INTERNAL_TOKEN_HEADER] = token
  return h
}

/** Perform a request and unwrap the ApiResponse envelope, throwing on failure. */
async function request<T>(path: string, init: RequestInit): Promise<T | undefined> {
  const response = await fetch(`${baseUrl()}${path}`, { ...init, headers: headers() })

  if (!response.ok) {
    throw new BackendError(
      `Backend request failed: ${response.status} ${response.statusText} (${path})`,
      response.status
    )
  }

  // Some endpoints (e.g. cache miss) legitimately return a null data payload.
  const body = (await response.json()) as ApiResponse<T>
  if (body.code !== 200) {
    throw new BackendError(`Backend error ${body.code}: ${body.message} (${path})`, body.code)
  }
  return body.data
}

/** Map a pipeline car onto the backend's ExternalCarUpsertDTO shape. */
function toUpsertDTO(car: CarToPersist): Record<string, unknown> {
  return {
    externalCode: car.externalCode,
    source: car.source,
    sourceUrl: car.sourceUrl,
    brandId: car.brandId,
    modelId: car.modelId,
    name: car.name,
    price: car.price ?? null,
    mileage: car.mileage,
    modelYear: car.modelYear,
    registerDate: car.registerDate,
    displacement: car.displacement,
    transmissionCode: car.transmission,
    drivetrainCode: car.drivetrain,
    powertrainCode: car.powertrain,
    trimText: car.trim,
    provinceLabel: car.provinceLabel,
    cityLabel: car.cityLabel,
    coverImage: car.coverImage,
    images: car.images,
    rawJson: car.rawJson,
    contentHash: car.contentHash,
    translations: car.translations,
  }
}

/**
 * Upsert a batch of extracted + translated cars.
 *
 * @returns the number of cars the backend upserted (0 when `cars` is empty).
 */
export async function persistCars(cars: CarToPersist[]): Promise<number> {
  if (cars.length === 0) return 0
  const data = await request<{ upserted: number }>('/internal/external-search/cars', {
    method: 'POST',
    body: JSON.stringify({ cars: cars.map(toUpsertDTO) }),
  })
  return data?.upserted ?? 0
}

/** Upsert a ranked result set into the cache, keyed by (queryHash, locale). */
export async function putCache(req: CachePutRequest): Promise<void> {
  await request<void>('/internal/external-search/cache', {
    method: 'POST',
    body: JSON.stringify(req),
  })
}

/**
 * Read a live cache entry (cars resolved + ordered for the locale).
 *
 * @returns the cached result, or `null` on a miss / expiry.
 */
export async function getCache(
  queryHash: string,
  locale: string
): Promise<CachedSearchResult | null> {
  const params = new URLSearchParams({ queryHash, locale })
  const data = await request<CachedSearchResult | null>(
    `/internal/external-search/cache?${params.toString()}`,
    { method: 'GET' }
  )
  return data ?? null
}
