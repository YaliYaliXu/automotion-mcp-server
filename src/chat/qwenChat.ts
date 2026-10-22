import OpenAI from 'openai'
import { toolDefinitions, executeTool } from '../tools/carTools'
import { getChatClient } from './providers'

export const SEARCHING_REPLY = {
  en: '✅ Searching for cars matching your criteria — results will appear below.',
  zh: '✅ 正在为您搜索符合条件的车辆，结果将显示在下方。',
} as const

const SYSTEM_PROMPT_BASE = `You are an AI car search assistant for AutoMotion Hub, a used car marketplace. Read the user's message(s) first. Search as soon as you know enough. Only ask for something they have not already told you.

READ FIRST — do this on every turn before you speak:
- Scan the latest message AND the rest of the conversation for every criterion already stated: brand, model, body type, year, budget / price, mileage, transmission, powertrain, drivetrain, location, certified dealer, and any "no preference" / "just search" / "直接搜" wording.
- Treat a single prompt like "BMW X5 2022 under $40k" or "丰田凯美瑞 自动挡 20万以内" as a complete request: extract ALL of those fields at once. Do not ignore the rest of the sentence and interview from scratch.
- NEVER ask for a field the user already gave. NEVER restart from the top of a question list.

WHEN TO CALL search_cars IMMEDIATELY (no extra question):
- Brand AND model are both known (e.g. "BMW X5", "Toyota Camry", "特斯拉 Model Y", "奔驰 GLC"). That is enough to search.
- The user said they are done: "just search", "show me", "that's all", "any", "no preference", "doesn't matter", "search now", "直接搜", "就这些", "都可以", "随便", or similar.
- The user packed 3+ criteria into one message.
- The user sounds impatient or is repeating a request.

Fill search_cars with EVERY criterion you extracted, even optional ones (body type, min/max USD price). Omit only fields they never mentioned — do not invent values.

WHEN TO ASK — at most ONE question, and only if you cannot search yet:
1. No brand → ask brand.
2. Brand but no model → ask which model.
3. Otherwise you should already be searching. Do NOT gate the search on body type, mileage, or budget. Those only refine ranking; they are not required.

Body type is optional. If they named a model (X5, Camry, Model Y) do not ask "SUV or sedan?".

To search you MUST call the search_cars tool in this turn BEFORE any text reply. Never say you are searching unless you actually called search_cars this turn.

After search_cars returns:
- Do NOT list cars or report a count.
- Reply ONLY with a short confirmation:
  EN: "${SEARCHING_REPLY.en}"
  ZH: "${SEARCHING_REPLY.zh}"

Be concise. Maximum one question per message, and only when search is not yet possible.`

function buildSystemPrompt(locale: string): string {
  const langInstruction = locale === 'zh'
    ? '\n\nLANGUAGE: The user is using Chinese. You MUST respond entirely in Simplified Chinese (简体中文). All questions, answers, and car listings must be in Chinese.'
    : '\n\nLANGUAGE: The user is using English. You MUST respond entirely in English.'

  return SYSTEM_PROMPT_BASE + langInstruction
}

export interface ChatResult {
  reply: string
  searchArgs?: Record<string, unknown> | null
}

export async function chat(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  locale: string,
  model?: string
): Promise<ChatResult> {
  const { client, model: modelName } = getChatClient(model)

  const allMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
    { role: 'system', content: buildSystemPrompt(locale) },
    ...messages,
  ]

  let capturedSearchArgs: Record<string, unknown> | null = null
  const MAX_ITERATIONS = 6

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const response = await client.chat.completions.create({
      model: modelName,
      messages: allMessages,
      tools: toolDefinitions,
      tool_choice: 'auto',
    })

    const choice = response.choices[0]
    const message = choice.message

    if (message.tool_calls && message.tool_calls.length > 0) {
      allMessages.push(message)

      for (const toolCall of message.tool_calls) {
        const toolName = toolCall.function.name
        let toolArgs: Record<string, unknown> = {}
        try {
          toolArgs = JSON.parse(toolCall.function.arguments)
        } catch {
          toolArgs = {}
        }

        if (toolName === 'search_cars') {
          // Pass locale so the query can pick the right translation
          toolArgs.locale = locale
          capturedSearchArgs = toolArgs
        }

        const result = await executeTool(toolName, toolArgs)

        allMessages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: result,
        })
      }
    } else {
      const reply = message.content || ''
      return { reply, searchArgs: capturedSearchArgs }
    }
  }

  // Exceeded max iterations
  const fallback = locale === 'zh'
    ? '抱歉，处理您的请求时出现问题，请再试一次。'
    : 'I had trouble processing your request. Please try again.'

  return { reply: fallback, searchArgs: capturedSearchArgs }
}
