import { pool } from './pool'
import dotenv from 'dotenv'
dotenv.config()

export const EXCHANGE_RATE = parseFloat(process.env.EXCHANGE_RATE_CNY_USD || '7.1')

export interface SearchParams {
  brand_name?: string
  model_name?: string
  car_type?: string
  max_price_usd?: number
  min_price_usd?: number
  certified_dealer?: boolean
  limit?: number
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

export async function searchCars(params: SearchParams): Promise<CarRow[]> {
  let sql = `SELECT c.id, c.car_code, c.price, COALESCE(t.name, c.name) AS display_name, b.name AS brand_name, b.name_en AS brand_name_en, m.name AS model_name, m.name_en AS model_name_en, c.mileage_label, c.capacity_label, c.category_type_label, c.province_label, c.city_label, c.plate_date, c.certified_dealer, c.cover_image FROM am_cars c LEFT JOIN am_cars_translation t ON c.car_code = t.car_code AND t.locale = 'en' LEFT JOIN sys_brand b ON c.brand_id = b.brand_id LEFT JOIN sys_series_model m ON c.model_id = m.model_id WHERE c.published = 1 AND (c.deleted IS NULL OR c.deleted = 0)`

  const queryParams: (string | number | boolean)[] = []

  if (params.brand_name) {
    sql += ` AND (b.name LIKE ? OR b.name_en LIKE ?)`
    queryParams.push(`%${params.brand_name}%`, `%${params.brand_name}%`)
  }

  if (params.model_name) {
    sql += ` AND (m.name LIKE ? OR m.name_en LIKE ?)`
    queryParams.push(`%${params.model_name}%`, `%${params.model_name}%`)
  }

  if (params.car_type) {
    sql += ` AND c.category_type_label LIKE ?`
    queryParams.push(`%${params.car_type}%`)
  }

  if (params.max_price_usd !== undefined) {
    const maxPriceCny = Math.round(params.max_price_usd * EXCHANGE_RATE)
    sql += ` AND c.price <= ?`
    queryParams.push(maxPriceCny)
  }

  if (params.min_price_usd !== undefined) {
    const minPriceCny = Math.round(params.min_price_usd * EXCHANGE_RATE)
    sql += ` AND c.price >= ?`
    queryParams.push(minPriceCny)
  }

  if (params.certified_dealer !== undefined) {
    sql += ` AND c.certified_dealer = ?`
    queryParams.push(params.certified_dealer ? 1 : 0)
  }

  sql += ` ORDER BY c.id DESC LIMIT ?`
  queryParams.push(params.limit || 10)

  const [rows] = await pool.query(sql, queryParams)
  return rows as CarRow[]
}

export async function getBrands(): Promise<BrandRow[]> {
  const [rows] = await pool.query(
    `SELECT DISTINCT b.brand_id, b.name, b.name_en FROM sys_brand b ORDER BY b.name`
  )
  return rows as BrandRow[]
}

export async function getCarTypes(): Promise<string[]> {
  const [rows] = await pool.query(
    `SELECT DISTINCT category_type_label FROM am_cars WHERE published=1 AND (deleted IS NULL OR deleted=0) AND category_type_label IS NOT NULL ORDER BY category_type_label`
  )
  return (rows as { category_type_label: string }[]).map((row) => row.category_type_label)
}

export async function getModelsForBrand(brand_name: string): Promise<ModelRow[]> {
  const [brandRows] = await pool.query(
    `SELECT brand_id FROM sys_brand WHERE name LIKE ? OR name_en LIKE ? LIMIT 1`,
    [`%${brand_name}%`, `%${brand_name}%`]
  )

  const brands = brandRows as { brand_id: number }[]
  if (brands.length === 0) return []

  const brandId = brands[0].brand_id
  const [modelRows] = await pool.query(
    `SELECT DISTINCT m.model_id, m.name, m.name_en FROM sys_series_model m INNER JOIN am_cars c ON c.model_id = m.model_id WHERE m.brand_id = ? AND c.published = 1 AND (c.deleted IS NULL OR c.deleted = 0) ORDER BY m.name`,
    [brandId]
  )

  return modelRows as ModelRow[]
}
