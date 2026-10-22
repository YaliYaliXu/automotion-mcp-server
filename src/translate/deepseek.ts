import OpenAI from 'openai'
import { getChatClient } from '../chat/providers'
import type { ExtractedCar } from '../search/types'

/**
 * Step 5 of the external-search pipeline: translate an extracted (usually
 * Chinese) car listing into the locales the site supports.
 *
 * Always uses the DeepSeek provider — Qwen has known issues translating car
 * data (recorded preference). One LLM call covers all requested locales. The
 * output maps onto am_external_cars_translations (keyed external_code + locale).
 *
 * Re-translation is gated by content hash: callers use {@link needsTranslation}
 * to skip cars whose stored translation hash already matches.
 */

/** Locales the site supports for external-car translations. */
export const SUPPORTED_LOCALES = ['en', 'ru', 'fr', 'ar'] as const

/** Always translate with DeepSeek regardless of the chat model in use. */
const TRANSLATION_PROVIDER = 'deepseek'

/** Mirrors a row of am_external_cars_translations (minus keys). */
export interface CarTranslation {
  name?: string
  trimLabel?: string
  transmissionLabel?: string
  drivetrainLabel?: string
  powertrainLabel?: string
  provinceLabel?: string
  cityLabel?: string
}

/**
 * Pick the glossary entries whose source term actually appears in the car's
 * source text, so the prompt only carries relevant hints (not the whole map).
 * Returns CN→target pairs ordered longest-source-first (the map already arrives
 * in that order from the backend) so multi-word terms win over substrings.
 */
function relevantGlossary(
  src: Record<string, string>,
  glossary: Record<string, string>
): Array<[string, string]> {
  const haystack = Object.values(src).join('\n')
  const pairs: Array<[string, string]> = []
  for (const [source, target] of Object.entries(glossary)) {
    if (source && target && haystack.includes(source)) pairs.push([source, target])
  }
  return pairs
}

/** Source fields worth translating, in a stable shape for the prompt. */
function sourceFields(car: ExtractedCar): Record<string, string> {
  const src: Record<string, string> = {}
  if (car.name) src.name = car.name
  if (car.trim) src.trim = car.trim
  if (car.transmission) src.transmission = car.transmission
  if (car.drivetrain) src.drivetrain = car.drivetrain
  if (car.powertrain) src.powertrain = car.powertrain
  if (car.provinceLabel) src.province = car.provinceLabel
  if (car.cityLabel) src.city = car.cityLabel
  return src
}

const TRANSLATE_TOOL: OpenAI.Chat.ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'set_translations',
    description:
      'Return natural, customer-facing translations of the car listing fields for every requested locale. ' +
      'Translate values; do not transliterate brand/model proper nouns unnecessarily. ' +
      'For coded fields (transmission/drivetrain/powertrain) produce the idiomatic localized label.',
    parameters: {
      type: 'object',
      properties: {
        translations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              locale: { type: 'string', description: 'BCP-47 locale code, e.g. "en", "ru", "fr", "ar".' },
              name: { type: 'string' },
              trim_label: { type: 'string' },
              transmission_label: { type: 'string' },
              drivetrain_label: { type: 'string' },
              powertrain_label: { type: 'string' },
              province_label: { type: 'string' },
              city_label: { type: 'string' },
            },
            required: ['locale'],
          },
        },
      },
      required: ['translations'],
    },
  },
}

interface RawTranslation {
  locale?: string
  name?: string
  trim_label?: string
  transmission_label?: string
  drivetrain_label?: string
  powertrain_label?: string
  province_label?: string
  city_label?: string
}

function rawToTranslation(raw: RawTranslation): CarTranslation {
  const t: CarTranslation = {}
  if (raw.name) t.name = raw.name
  if (raw.trim_label) t.trimLabel = raw.trim_label
  if (raw.transmission_label) t.transmissionLabel = raw.transmission_label
  if (raw.drivetrain_label) t.drivetrainLabel = raw.drivetrain_label
  if (raw.powertrain_label) t.powertrainLabel = raw.powertrain_label
  if (raw.province_label) t.provinceLabel = raw.province_label
  if (raw.city_label) t.cityLabel = raw.city_label
  return t
}

const BATCH_TRANSLATE_TOOL: OpenAI.Chat.ChatCompletionTool = {
  type: 'function',
  function: {
    name: 'set_batch_translations',
    description:
      'Return natural, customer-facing translations of each car listing, one entry per input index. ' +
      'Translate values; do not transliterate brand/model proper nouns unnecessarily.',
    parameters: {
      type: 'object',
      properties: {
        cars: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              index: { type: 'integer' },
              name: { type: 'string' },
              trim_label: { type: 'string' },
              transmission_label: { type: 'string' },
              drivetrain_label: { type: 'string' },
              powertrain_label: { type: 'string' },
              province_label: { type: 'string' },
              city_label: { type: 'string' },
            },
            required: ['index'],
          },
        },
      },
      required: ['cars'],
    },
  },
}

/** Cars per batch call: large enough to save round-trips, small enough to keep output fast. */
const BATCH_SIZE = 12

/**
 * Translate many cars into ONE locale with one DeepSeek call per
 * {@link BATCH_SIZE} cars (batches run in parallel). Used by the web tier,
 * where a search yields dozens of cars and a call per car is too slow.
 *
 * @returns translations aligned with `cars`; undefined where a batch failed.
 */
export async function translateCarsBatch(
  cars: ExtractedCar[],
  locale: string,
  glossary: Record<string, string> = {}
): Promise<(CarTranslation | undefined)[]> {
  const out: (CarTranslation | undefined)[] = new Array(cars.length).fill(undefined)
  const { client, model: modelName } = getChatClient(TRANSLATION_PROVIDER)

  const batches: number[][] = []
  for (let i = 0; i < cars.length; i += BATCH_SIZE) {
    batches.push(cars.slice(i, i + BATCH_SIZE).map((_, j) => i + j))
  }

  await Promise.all(
    batches.map(async (indexes) => {
      const items = indexes
        .map((index) => ({ index, ...sourceFields(cars[index]) }))
        .filter((item) => Object.keys(item).length > 1)
      if (items.length === 0) return

      const hints = relevantGlossary(
        Object.fromEntries(items.map((it) => [String(it.index), Object.values(it).join(' ')])),
        glossary
      )
      const glossaryBlock =
        hints.length > 0
          ? '\n\nAuthoritative glossary — when a source term below appears, you MUST use the given ' +
            'translation for it verbatim:\n' +
            hints.map(([s, target]) => `  ${s} → ${target}`).join('\n')
          : ''

      try {
        const response = await client.chat.completions.create({
          model: modelName,
          messages: [
            {
              role: 'system',
              content:
                'You are a professional automotive translator. Translate used-car listing fields accurately ' +
                'and idiomatically. Call set_batch_translations exactly once, with one entry per input index.',
            },
            {
              role: 'user',
              content:
                `Target locale: ${locale}\n\nCars (JSON):\n${JSON.stringify(items)}` + glossaryBlock,
            },
          ],
          tools: [BATCH_TRANSLATE_TOOL],
          tool_choice: { type: 'function', function: { name: 'set_batch_translations' } },
        })
        const args = response.choices[0]?.message?.tool_calls?.[0]?.function?.arguments
        const parsed = args ? (JSON.parse(args) as { cars?: (RawTranslation & { index?: number })[] }) : {}
        const allowed = new Set(indexes)
        for (const raw of parsed.cars ?? []) {
          if (typeof raw.index === 'number' && allowed.has(raw.index)) out[raw.index] = rawToTranslation(raw)
        }
      } catch {
        // leave this batch untranslated; cards fall back to the original text
      }
    })
  )
  return out
}

/** True when the car's current content differs from a stored translation hash. */
export function needsTranslation(car: ExtractedCar, storedHash?: string): boolean {
  return !storedHash || storedHash !== car.contentHash
}

/**
 * Translate an extracted car into the given locales (defaults to all supported).
 *
 * @returns a map of locale → {@link CarTranslation}. Empty when there is nothing
 *          translatable or no locales were requested.
 */
export async function translateCar(
  car: ExtractedCar,
  locales: readonly string[] = SUPPORTED_LOCALES,
  model?: string,
  glossary: Record<string, string> = {}
): Promise<Record<string, CarTranslation>> {
  const src = sourceFields(car)
  if (Object.keys(src).length === 0 || locales.length === 0) return {}

  // model param accepted for symmetry, but translation is pinned to DeepSeek.
  void model
  const { client, model: modelName } = getChatClient(TRANSLATION_PROVIDER)

  // Inject only the glossary terms present in the source text as an
  // authoritative reference, so external translations match the catalog.
  const hints = relevantGlossary(src, glossary)
  const glossaryBlock =
    hints.length > 0
      ? '\n\nAuthoritative glossary — when a source term below appears, you MUST use the given ' +
        'translation for it verbatim (locked catalog terms; do not paraphrase):\n' +
        hints.map(([s, target]) => `  ${s} → ${target}`).join('\n')
      : ''

  const response = await client.chat.completions.create({
    model: modelName,
    messages: [
      {
        role: 'system',
        content:
          'You are a professional automotive translator. Translate used-car listing fields accurately ' +
          'and idiomatically for each target locale. Call set_translations exactly once.',
      },
      {
        role: 'user',
        content:
          `Target locales: ${locales.join(', ')}\n\n` +
          `Source fields (JSON):\n${JSON.stringify(src, null, 2)}` +
          glossaryBlock,
      },
    ],
    tools: [TRANSLATE_TOOL],
    tool_choice: { type: 'function', function: { name: 'set_translations' } },
  })

  const toolCall = response.choices[0]?.message?.tool_calls?.[0]
  if (!toolCall?.function?.arguments) return {}

  let parsed: { translations?: RawTranslation[] } = {}
  try {
    parsed = JSON.parse(toolCall.function.arguments)
  } catch {
    return {}
  }

  const requested = new Set(locales)
  const out: Record<string, CarTranslation> = {}
  for (const raw of parsed.translations ?? []) {
    if (raw.locale && requested.has(raw.locale)) {
      out[raw.locale] = rawToTranslation(raw)
    }
  }
  return out
}
