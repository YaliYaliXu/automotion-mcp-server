import { pool } from './pool'
import { EXCHANGE_RATE } from './carQueries'
import type { SearchTarget } from '../search/searchTarget'
import type { ExtractedCar } from '../search/types'
import { TRANSMISSION_MAP, POWERTRAIN_MAP } from '../search/carstat'

/**
 * Local tier of the AI search: reads the backend's carstat inventory mirror
 * (am_carstat_cars, ~1.7M rows synced from dongchedi / che168 / SeekAuto).
 *
 * The table is far too large for name LIKE scans, so make/model are first
 * resolved through our dictionary (am_sys_brand.carstat_brand_id,
 * am_sys_brand_series.carstat_model_id) and the car query filters on the
 * indexed carstat_brand_id / carstat_model_id columns.
 */

export interface MirrorIds {
  carstatBrandId: number
  /** Resolved carstat model ids; empty when the user gave no model or none resolved. */
  carstatModelIds: number[]
  /** English model name to LIKE-match on model_name when the model didn't resolve to ids. */
  modelNameLike?: string
}

export interface MirrorCar extends ExtractedCar {
  /** Our public car code ("CS-<carstat_id>") for the in-app car detail page. */
  carCode: string
}

export interface MirrorRow {
  carstat_id: string
  year: number | null
  brand_name: string | null
  model_name: string | null
  badge: string | null
  transmission_name: string | null
  fuel_name: string | null
  engine_volume: number | null
  primary_source_name: string | null
  primary_domain: string | null
  primary_url: string | null
  primary_price: number | null
  primary_currency: string | null
  primary_odometer: number | null
  primary_cover_image: string | null
  primary_title_json: Record<string, string> | string | null
}

/** Our body-type vocabulary → am_carstat_cars.body_type_name values. */
const BODY_TYPE_MAP: Record<string, string[]> = {
  sedan: ['sedan'],
  suv: ['suv'],
  hatchback: ['hatchback'],
  mpv: ['van', 'minivan'],
  van: ['van', 'minivan'],
  pickup: ['pickup'],
  coupe: ['coupe'],
  sports: ['sport_car', 'coupe'],
  wagon: ['wagon'],
  convertible: ['convertible', 'cabriolet'],
}

function invert(map: Record<string, string>): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const [carstatName, ours] of Object.entries(map)) (out[ours] ??= []).push(carstatName)
  return out
}

const TRANSMISSION_NAMES = invert(TRANSMISSION_MAP)
const FUEL_NAMES = invert(POWERTRAIN_MAP)

function uniq(values: (string | undefined)[]): string[] {
  return [...new Set(values.map((v) => v?.trim()).filter((v): v is string => !!v))]
}

/**
 * Resolve the target's make/model to carstat ids via our dictionary.
 * Model lookup goes exact series name → series LIKE → per-variant model names,
 * so "X5" picks the X5 series and not "X5 M" / "iX5".
 *
 * @returns null when the brand has no carstat mapping (local tier can't run).
 */
export async function resolveMirrorIds(target: SearchTarget): Promise<MirrorIds | null> {
  const makes = uniq([target.make, target.makeEn, target.makeZh])
  if (makes.length === 0) return null

  const [brandRows] = await pool.query(
    `SELECT brand_id, carstat_brand_id, name, name_en FROM am_sys_brand
     WHERE carstat_brand_id IS NOT NULL
       AND (name IN (?) OR name_en IN (?) OR ${makes.map(() => 'name LIKE ? OR name_en LIKE ?').join(' OR ')})
     ORDER BY (name IN (?) OR name_en IN (?)) DESC, CHAR_LENGTH(name_en)
     LIMIT 1`,
    [makes, makes, ...makes.flatMap((m) => [`%${m}%`, `%${m}%`]), makes, makes]
  )
  const brand = (brandRows as { brand_id: number; carstat_brand_id: number; name: string; name_en: string }[])[0]
  if (!brand) return null

  const ids: MirrorIds = { carstatBrandId: brand.carstat_brand_id, carstatModelIds: [] }
  const models = uniq([target.model, target.modelEn, target.modelZh])
  if (models.length === 0) return ids

  // Series names are often brand-prefixed ("宝马X5", "BMW X5").
  const brandNames = uniq([brand.name, brand.name_en])
  const exactNames = uniq([
    ...models,
    ...models.flatMap((m) => brandNames.flatMap((b) => [`${b}${m}`, `${b} ${m}`])),
  ])
  const likes = models.flatMap((m) => [`%${m}%`, `%${m}%`])
  const likeSql = models.map(() => 'name LIKE ? OR name_en LIKE ?').join(' OR ')

  const lookups: [string, unknown[]][] = [
    [
      `SELECT DISTINCT carstat_model_id FROM am_sys_brand_series
       WHERE brand_id = ? AND carstat_model_id IS NOT NULL AND (name IN (?) OR name_en IN (?))`,
      [brand.brand_id, exactNames, exactNames],
    ],
    [
      `SELECT DISTINCT carstat_model_id FROM am_sys_brand_series
       WHERE brand_id = ? AND carstat_model_id IS NOT NULL AND (${likeSql})`,
      [brand.brand_id, ...likes],
    ],
    [
      `SELECT DISTINCT bs.carstat_model_id FROM am_sys_series_model m
       JOIN am_sys_brand_series bs ON m.series_id = bs.series_id
       WHERE bs.brand_id = ? AND bs.carstat_model_id IS NOT NULL
         AND (${models.map(() => 'm.name LIKE ? OR m.name_en LIKE ?').join(' OR ')})`,
      [brand.brand_id, ...likes],
    ],
  ]
  for (const [sql, params] of lookups) {
    const [rows] = await pool.query(sql, params)
    const found = (rows as { carstat_model_id: number }[]).map((r) => r.carstat_model_id)
    if (found.length > 0) {
      ids.carstatModelIds = found
      return ids
    }
  }

  // No dictionary match: fall back to carstat's own (English) model_name.
  ids.modelNameLike = target.modelEn ?? target.model
  return ids
}

/** USD price expression; che168 rows are priced in USD, everything else in CNY. */
const PRICE_USD_SQL = `(CASE WHEN LOWER(primary_currency) = 'usd' THEN primary_price ELSE primary_price / ? END)`

/**
 * Query active mirror cars for the resolved ids. Price and mileage are hard
 * filters (the user's stated limits); year / fuel / transmission / engine /
 * body type only boost rank, so a car with an unstated field can still show.
 */
export async function queryMirror(
  target: SearchTarget,
  ids: MirrorIds,
  limit: number
): Promise<MirrorRow[]> {
  const where: string[] = [`status = 'active'`, `has_active_listing = 1`, `carstat_brand_id = ?`]
  const params: unknown[] = [ids.carstatBrandId]

  if (ids.carstatModelIds.length > 0) {
    where.push(`carstat_model_id IN (?)`)
    params.push(ids.carstatModelIds)
  } else if (ids.modelNameLike) {
    where.push(`model_name LIKE ?`)
    params.push(`%${ids.modelNameLike}%`)
  }
  if (target.priceMax !== undefined) {
    where.push(`${PRICE_USD_SQL} <= ?`)
    params.push(EXCHANGE_RATE, target.priceMax)
  }
  if (target.priceMin !== undefined && target.priceMin > 0) {
    where.push(`${PRICE_USD_SQL} >= ?`)
    params.push(EXCHANGE_RATE, target.priceMin)
  }
  if (target.mileageMax !== undefined) {
    where.push(`primary_odometer <= ?`)
    params.push(target.mileageMax)
  }

  const boosts: string[] = []
  const boostParams: unknown[] = []
  if (target.year !== undefined) {
    boosts.push(`IFNULL(year = ?, 0) * 25`)
    boostParams.push(target.year)
  }
  if (target.displacement !== undefined) {
    boosts.push(`IFNULL(ABS(engine_volume - ?) < 50, 0) * 20`)
    boostParams.push(Math.round(target.displacement * 1000))
  }
  const fuels = target.powertrain ? FUEL_NAMES[target.powertrain] : undefined
  if (fuels) {
    boosts.push(`IFNULL(fuel_name IN (?), 0) * 15`)
    boostParams.push(fuels)
  }
  const transmissions = target.transmission ? TRANSMISSION_NAMES[target.transmission] : undefined
  if (transmissions) {
    boosts.push(`IFNULL(transmission_name IN (?), 0) * 12`)
    boostParams.push(transmissions)
  }
  const bodies = target.bodyType ? BODY_TYPE_MAP[target.bodyType] : undefined
  if (bodies) {
    boosts.push(`IFNULL(body_type_name IN (?), 0) * 10`)
    boostParams.push(bodies)
  }

  const orderBy = boosts.length > 0 ? `(${boosts.join(' + ')}) DESC, last_seen_at DESC` : `last_seen_at DESC`
  const sql = `
    SELECT carstat_id, year, brand_name, model_name, badge, transmission_name, fuel_name,
           engine_volume, primary_source_name, primary_domain, primary_url, primary_price,
           primary_currency, primary_odometer, primary_cover_image, primary_title_json
    FROM am_carstat_cars
    WHERE ${where.join(' AND ')}
    ORDER BY ${orderBy}
    LIMIT ?`

  const [rows] = await pool.query(sql, [...params, ...boostParams, limit])
  return rows as MirrorRow[]
}

const CJK = /[一-鿿]/

function parseTitle(raw: MirrorRow['primary_title_json']): Record<string, string> {
  if (!raw) return {}
  if (typeof raw === 'object') return raw
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Display name for the locale. SeekAuto rows often carry Chinese text under
 * title.en, so for non-Chinese locales a CJK title is replaced by the
 * structured (English) year + brand + model + badge.
 */
function displayName(row: MirrorRow, locale: string): string | undefined {
  const title = parseTitle(row.primary_title_json)
  const composed = [row.year, row.brand_name, row.model_name, row.badge && !CJK.test(row.badge) ? row.badge : null]
    .filter(Boolean)
    .join(' ')
  const localized = title[locale] ?? (locale === 'zh' ? title.zh ?? title.en : title.en ?? title.zh)
  if (localized && (locale === 'zh' || !CJK.test(localized))) return localized
  return composed || localized || undefined
}

/** Listing price normalized to CNY (che168 lists in USD). */
export function priceCny(row: Pick<MirrorRow, 'primary_price' | 'primary_currency'>): number | null {
  if (row.primary_price == null) return null
  if (row.primary_currency?.toLowerCase() === 'usd') return Math.round(row.primary_price * EXCHANGE_RATE)
  return row.primary_price
}

/** Map a mirror row onto the pipeline's car shape. */
export function mapMirrorRow(row: MirrorRow, locale: string): MirrorCar {
  const source = row.primary_source_name ?? row.primary_domain ?? 'carstat'
  return {
    externalCode: `carstat:${row.carstat_id}`,
    carCode: `CS-${row.carstat_id}`,
    source,
    sourceUrl: row.primary_url ?? '',
    make: row.brand_name ?? undefined,
    model: row.model_name ?? undefined,
    name: displayName(row, locale),
    price: priceCny(row),
    mileage: row.primary_odometer ?? undefined,
    modelYear: row.year ?? undefined,
    displacement: row.engine_volume ? row.engine_volume / 1000 : undefined,
    transmission: row.transmission_name ? TRANSMISSION_MAP[row.transmission_name] : undefined,
    powertrain: row.fuel_name ? POWERTRAIN_MAP[row.fuel_name] : undefined,
    trim: row.badge ?? undefined,
    coverImage: row.primary_cover_image ?? undefined,
    images: row.primary_cover_image ? [row.primary_cover_image] : undefined,
  }
}

/**
 * Search the local mirror for the target.
 *
 * @returns null when the brand can't be resolved to a carstat id (caller
 *   should fall back to another source); otherwise the mapped cars (may be empty).
 */
export async function searchMirror(target: SearchTarget, limit: number): Promise<MirrorCar[] | null> {
  const ids = await resolveMirrorIds(target)
  if (!ids) return null
  const rows = await queryMirror(target, ids, limit)
  return rows.map((r) => mapMirrorRow(r, target.locale))
}
