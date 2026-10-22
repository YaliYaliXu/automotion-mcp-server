import { pool } from './pool'
import dotenv from 'dotenv'
dotenv.config()

export const EXCHANGE_RATE = parseFloat(process.env.EXCHANGE_RATE_CNY_USD || '7.1')

// DB stores category_type_label in Chinese. Map English AI terms → Chinese DB values.
// A single English term can match multiple Chinese labels (e.g. "SUV" → both entries).
const CAR_TYPE_MAP: Record<string, string[]> = {
  'sedan':       ['轿车'],
  'suv':         ['越野车/SUV'],
  'mpv':         ['商务车/MPV'],
  'minivan':     ['商务车/MPV'],
  'hatchback':   ['掀背'],
  'van':         ['面包车'],
  'pickup':      ['皮卡'],
  'truck':       ['皮卡', '货车'],
  'sports car':  ['跑车'],
  'sports':      ['跑车'],
  'coupe':       ['轿跑车'],
  'wagon':       ['旅行车'],
  'convertible': ['敞篷'],
  'bus':         ['客车'],
  'rv':          ['房车'],
  'off-road':    ['越野车/SUV'],
}

/** Translate an English car type from the AI into the Chinese DB label(s). */
function resolveCarType(car_type: string): string[] {
  const key = car_type.trim().toLowerCase()
  // Exact match first
  if (CAR_TYPE_MAP[key]) return CAR_TYPE_MAP[key]
  // Partial match — e.g. "Sports Car" contains "sports"
  for (const [en, zh] of Object.entries(CAR_TYPE_MAP)) {
    if (key.includes(en) || en.includes(key)) return zh
  }
  // Fallback: pass through as-is (handles Chinese input directly)
  return [car_type]
}

export interface SearchParams {
  brand_name?: string
  model_name?: string
  car_type?: string
  max_price_usd?: number
  min_price_usd?: number
  certified_dealer?: boolean
  limit?: number
  locale?: string
}

export interface CarRow {
  id: number
  car_code: string
  price: number | null
  display_name: string
  brand_name: string | null
  brand_name_en: string | null
  model_name: string | null
  model_name_en: string | null
  mileage_label: string | null
  capacity_label: string | null
  category_type_label: string | null
  province_label: string | null
  city_label: string | null
  plate_date: string | null
  certified_dealer: number | null
  cover_image: string | null
}

export interface BrandRow {
  brand_id: number
  name: string
  name_en: string
}

export interface ModelRow {
  model_id: number
  name: string
  name_en: string
}

// Brand→Model join chain:
//   am_cars.model_id → am_sys_series_model.model_id
//   am_sys_series_model.series_id → am_sys_brand_series.series_id
//   am_sys_brand_series.brand_id  → am_sys_brand.brand_id

export async function searchCars(params: SearchParams): Promise<CarRow[]> {
  const locale = params.locale || 'zh'

  // Use translation table for the car name when locale is 'en'.
  // COLLATE on both sides of COALESCE is required when the two source tables
  // have different default collations (utf8mb4_0900_ai_ci vs utf8mb4_unicode_ci).
  const nameExpr = locale === 'en'
    ? `COALESCE(t.name COLLATE utf8mb4_unicode_ci, c.name COLLATE utf8mb4_unicode_ci)`
    : `c.name COLLATE utf8mb4_unicode_ci`

  let sql = `
    SELECT
      c.id, c.car_code, c.price,
      ${nameExpr} AS display_name,
      b.name COLLATE utf8mb4_unicode_ci AS brand_name,
      b.name_en COLLATE utf8mb4_unicode_ci AS brand_name_en,
      m.name COLLATE utf8mb4_unicode_ci AS model_name,
      m.name_en COLLATE utf8mb4_unicode_ci AS model_name_en,
      c.mileage_label, c.capacity_label, c.category_type_label,
      c.province_label, c.city_label, c.plate_date,
      c.certified_dealer, c.cover_image
    FROM am_cars c
    LEFT JOIN am_cars_translations t
      ON c.car_code COLLATE utf8mb4_unicode_ci = t.car_code COLLATE utf8mb4_unicode_ci
      AND t.locale COLLATE utf8mb4_unicode_ci = 'en'
    LEFT JOIN am_sys_series_model m
      ON c.model_id = m.model_id
    LEFT JOIN am_sys_brand_series bs
      ON m.series_id = bs.series_id
    LEFT JOIN am_sys_brand b
      ON bs.brand_id = b.brand_id
    WHERE c.published = 1`

  const queryParams: (string | number | boolean)[] = []

  if (params.brand_name) {
    sql += ` AND (b.name COLLATE utf8mb4_unicode_ci LIKE ? OR b.name_en COLLATE utf8mb4_unicode_ci LIKE ?)`
    queryParams.push(`%${params.brand_name}%`, `%${params.brand_name}%`)
  }

  if (params.model_name) {
    sql += ` AND (m.name COLLATE utf8mb4_unicode_ci LIKE ? OR m.name_en COLLATE utf8mb4_unicode_ci LIKE ?)`
    queryParams.push(`%${params.model_name}%`, `%${params.model_name}%`)
  }

  if (params.car_type) {
    const dbTypes = resolveCarType(params.car_type)
    const placeholders = dbTypes.map(() => `c.category_type_label COLLATE utf8mb4_unicode_ci LIKE ?`).join(' OR ')
    sql += ` AND (${placeholders})`
    dbTypes.forEach(t => queryParams.push(`%${t}%`))
  }

  if (params.max_price_usd !== undefined) {
    sql += ` AND c.price <= ?`
    queryParams.push(Math.round(params.max_price_usd * EXCHANGE_RATE))
  }

  if (params.min_price_usd !== undefined && params.min_price_usd > 0) {
    sql += ` AND c.price >= ?`
    queryParams.push(Math.round(params.min_price_usd * EXCHANGE_RATE))
  }

  if (params.certified_dealer) {
    sql += ` AND c.certified_dealer = 1`
  }

  sql += ` ORDER BY c.id DESC LIMIT ?`
  queryParams.push(params.limit || 10)

  const [rows] = await pool.query(sql, queryParams)
  return rows as CarRow[]
}

export async function countCars(params: Omit<SearchParams, 'limit' | 'locale'>): Promise<number> {
  let sql = `
    SELECT COUNT(*) as total
    FROM am_cars c
    LEFT JOIN am_cars_translations t
      ON c.car_code COLLATE utf8mb4_unicode_ci = t.car_code COLLATE utf8mb4_unicode_ci
      AND t.locale COLLATE utf8mb4_unicode_ci = 'en'
    LEFT JOIN am_sys_series_model m
      ON c.model_id = m.model_id
    LEFT JOIN am_sys_brand_series bs
      ON m.series_id = bs.series_id
    LEFT JOIN am_sys_brand b
      ON bs.brand_id = b.brand_id
    WHERE c.published = 1`

  const queryParams: (string | number | boolean)[] = []

  if (params.brand_name) {
    sql += ` AND (b.name COLLATE utf8mb4_unicode_ci LIKE ? OR b.name_en COLLATE utf8mb4_unicode_ci LIKE ?)`
    queryParams.push(`%${params.brand_name}%`, `%${params.brand_name}%`)
  }
  if (params.model_name) {
    sql += ` AND (m.name COLLATE utf8mb4_unicode_ci LIKE ? OR m.name_en COLLATE utf8mb4_unicode_ci LIKE ?)`
    queryParams.push(`%${params.model_name}%`, `%${params.model_name}%`)
  }
  if (params.car_type) {
    const dbTypes = resolveCarType(params.car_type)
    const placeholders = dbTypes.map(() => `c.category_type_label COLLATE utf8mb4_unicode_ci LIKE ?`).join(' OR ')
    sql += ` AND (${placeholders})`
    dbTypes.forEach(t => queryParams.push(`%${t}%`))
  }
  if (params.max_price_usd !== undefined) {
    sql += ` AND c.price <= ?`
    queryParams.push(Math.round(params.max_price_usd * EXCHANGE_RATE))
  }
  if (params.min_price_usd !== undefined && params.min_price_usd > 0) {
    sql += ` AND c.price >= ?`
    queryParams.push(Math.round(params.min_price_usd * EXCHANGE_RATE))
  }
  if (params.certified_dealer) {
    sql += ` AND c.certified_dealer = 1`
  }

  const [rows] = await pool.query(sql, queryParams)
  return (rows as { total: number }[])[0]?.total ?? 0
}

export async function getBrands(): Promise<BrandRow[]> {
  const [rows] = await pool.query(
    `SELECT brand_id, name, name_en FROM am_sys_brand ORDER BY name`
  )
  return rows as BrandRow[]
}

// English label → Chinese DB value mapping (keep in sync with CAR_TYPE_MAP above)
const CAR_TYPE_EN_LABEL: Record<string, string> = {
  '轿车':      'Sedan',
  '越野车/SUV': 'SUV',
  '商务车/MPV': 'MPV',
  '掀背':      'Hatchback',
  '面包车':    'Van',
  '皮卡':      'Pickup',
  '跑车':      'Sports Car',
  '轿跑车':    'Coupe',
  '旅行车':    'Wagon',
  '客车':      'Bus',
  '敞篷':      'Convertible',
  '货车':      'Truck',
  '房车':      'RV',
}

export async function getCarTypes(): Promise<string[]> {
  const [rows] = await pool.query(
    `SELECT DISTINCT category_type_label
     FROM am_cars
     WHERE published = 1 AND category_type_label IS NOT NULL
     ORDER BY category_type_label`
  )
  // Return "English (中文)" format so the AI uses the correct English term as filter input
  return (rows as { category_type_label: string }[]).map((r) => {
    const en = CAR_TYPE_EN_LABEL[r.category_type_label]
    return en ? `${en} (${r.category_type_label})` : r.category_type_label
  })
}

export async function getModelsForBrand(brand_name: string): Promise<ModelRow[]> {
  // Resolve brand_id from name
  const [brandRows] = await pool.query(
    `SELECT brand_id FROM am_sys_brand WHERE name COLLATE utf8mb4_unicode_ci LIKE ? OR name_en COLLATE utf8mb4_unicode_ci LIKE ? LIMIT 1`,
    [`%${brand_name}%`, `%${brand_name}%`]
  )
  const brands = brandRows as { brand_id: number }[]
  if (brands.length === 0) return []

  const brandId = brands[0].brand_id

  // brand_id → series_ids → model_ids in stock
  const [modelRows] = await pool.query(
    `SELECT DISTINCT m.model_id, m.name, m.name_en
     FROM am_sys_series_model m
     INNER JOIN am_sys_brand_series bs ON m.series_id = bs.series_id
     INNER JOIN am_cars c ON c.model_id = m.model_id
     WHERE bs.brand_id = ? AND c.published = 1
     ORDER BY m.name`,
    [brandId]
  )
  return modelRows as ModelRow[]
}

export interface ResolvedIds {
  brand_id?: number
  /** First matching model_id, retained for single-car scoring paths (extract /
   *  searchTarget) that compare one listing's model against one target model. */
  model_id?: number
  /** ALL matching model_ids. am_sys_series_model rows are per-variant (e.g.
   *  "2023款 X5 M 4.4T 雷霆版"), so a fuzzy "X5" query matches many rows.
   *  The count query (countCars) uses a name-LIKE that fans out to all of
   *  them; the inventory-display query must use IN(<these ids>) to line up
   *  with the count — otherwise it filters to the one arbitrary "first" row
   *  and shows 1 result when the chat message promised 211. */
  model_ids?: number[]
  /** Canonical Chinese brand name (am_sys_brand.name) — used to build a
   *  Chinese-language web-search query that hits the real Chinese marketplaces. */
  brand_name_zh?: string
  /** Canonical Chinese model name (am_sys_series_model.name). */
  model_name_zh?: string
}

export async function resolveSearchIds(
  brand_name?: string,
  model_name?: string
): Promise<ResolvedIds> {
  const result: ResolvedIds = {}

  if (brand_name) {
    const [rows] = await pool.query(
      `SELECT brand_id, name FROM am_sys_brand
       WHERE name COLLATE utf8mb4_unicode_ci LIKE ?
          OR name_en COLLATE utf8mb4_unicode_ci LIKE ?
       LIMIT 1`,
      [`%${brand_name}%`, `%${brand_name}%`]
    )
    const brandRows = rows as { brand_id: number; name: string }[]
    if (brandRows.length > 0) {
      result.brand_id = brandRows[0].brand_id
      if (brandRows[0].name) result.brand_name_zh = brandRows[0].name
    }
  }

  if (model_name && result.brand_id) {
    // No LIMIT — collect every variant matching the fuzzy name so the display
    // path can filter with IN(...) and match countCars' fan-out.
    // Rows are per-variant ("2023款 X5 M 4.4T 雷霆版"); order the series that
    // best matches the asked-for model first ("X5" over "X5 M") and report its
    // series name as the canonical Chinese model, not a variant title.
    const [rows] = await pool.query(
      `SELECT m.model_id, m.name, bs.name AS series_name
       FROM am_sys_series_model m
       INNER JOIN am_sys_brand_series bs ON m.series_id = bs.series_id
       WHERE bs.brand_id = ?
         AND (m.name COLLATE utf8mb4_unicode_ci LIKE ? OR m.name_en COLLATE utf8mb4_unicode_ci LIKE ?)
       ORDER BY (bs.name COLLATE utf8mb4_unicode_ci = ? OR bs.name_en COLLATE utf8mb4_unicode_ci = ?) DESC,
                CHAR_LENGTH(bs.name)`,
      [result.brand_id, `%${model_name}%`, `%${model_name}%`, model_name, model_name]
    )
    const modelRows = rows as { model_id: number; name: string; series_name: string | null }[]
    if (modelRows.length > 0) {
      result.model_id = modelRows[0].model_id
      result.model_ids = modelRows.map((r) => r.model_id)
      const zh = modelRows[0].series_name ?? modelRows[0].name
      if (zh) result.model_name_zh = zh
    }
  }

  return result
}
