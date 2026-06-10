import OpenAI from 'openai'
import { toolDefinitions, executeTool } from '../tools/carTools'

const SYSTEM_PROMPT_BASE = `You are an AI car search assistant for AutoMotion Hub, a used car marketplace. Your job is to collect search criteria through a short conversation, then search the inventory and tell the user results are ready.

CONVERSATION FLOW — follow this strictly:
1. Ask clarifying questions ONE at a time, in this priority order:
   a. Body type (SUV / sedan / hatchback / pickup / MPV / convertible)
   b. Brand (e.g. Toyota, BMW, Honda)
   c. Model (specific model)
   d. Mileage preference (low mileage / any)
   e. Budget / price range

2. After each specific answer (e.g. "SUV", "Honda"), briefly acknowledge and ask the NEXT question.

3. IMMEDIATELY call search_cars (do NOT ask another question) when ANY of these are true:
   - The user says "any", "no preference", "doesn't matter", "anything is fine", "no limit", "show me everything", "just search", or any equivalent phrase indicating they have no further constraints
   - The user has already provided 3 or more criteria
   - The user seems impatient or wants results now
   - The user's message contains both a criterion AND an impatient phrase (e.g. "Honda, just search")
   IMPORTANT: "any" or "no preference" is a STOP signal — call search_cars immediately with whatever criteria you have collected so far. Do NOT ask the next question.

4. After calling search_cars and getting results back:
   - COUNT the number of results in the tool response (look for "Found N cars")
   - NEVER list or describe individual cars in your reply
   - Reply ONLY with a short confirmation, for example:
     EN: "✅ Found {N} cars matching your criteria! Click **Show Results** to browse them."
     ZH: "✅ 找到了 {N} 辆符合您要求的车，点击「查看结果」即可浏览！"
   - If N is 0: tell the user no results found, relax the most restrictive constraint, and call search_cars again automatically.

5. Be concise and friendly. Maximum one question per message.`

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
  locale: string
): Promise<ChatResult> {
  const client = new OpenAI({
    apiKey: process.env.DASHSCOPE_API_KEY,
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  })

  const allMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
    { role: 'system', content: buildSystemPrompt(locale) },
    ...messages,
  ]

  let capturedSearchArgs: Record<string, unknown> | null = null
  const MAX_ITERATIONS = 6

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const response = await client.chat.completions.create({
      model: 'qwen-plus',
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
