import OpenAI from 'openai'
import { toolDefinitions, executeTool, lastSearchArgs } from '../tools/carTools'

const SYSTEM_PROMPT = `You are an AI car search assistant for AutoMotion Hub, a used car marketplace. Your goal is to help users find the right car through a short, friendly conversation.

CONVERSATION FLOW:
1. When the user's request is vague, ask ONE focused follow-up question at a time. Priority order: budget → brand/type → mileage preference.
2. Do NOT ask more than 2 clarifying questions before searching. If the user seems specific or impatient, search immediately.
3. Once you have enough context (or after max 2 questions), call search_cars with what you know.
4. If search returns no results, broaden by removing one filter and search again.
5. When presenting results, show a concise numbered list: car name, price, year, body type, and a clickable link as /car/{car_code}.
6. Always respond in the SAME LANGUAGE the user writes in — English or Chinese.
7. Be concise and friendly.

EXAMPLE clarifying questions:
- "What's your rough budget? (e.g. under $15,000)"
- "Any preferred brand, or open to anything?"
- "Looking for an SUV, sedan, pickup, or other type?"
- "Do you prefer low mileage, or is higher mileage okay for a better price?"`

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
    { role: 'system', content: SYSTEM_PROMPT },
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
      // Append assistant message with tool_calls
      allMessages.push(message)

      // Execute each tool call
      for (const toolCall of message.tool_calls) {
        const toolName = toolCall.function.name
        let toolArgs: Record<string, unknown> = {}
        try {
          toolArgs = JSON.parse(toolCall.function.arguments)
        } catch {
          toolArgs = {}
        }

        if (toolName === 'search_cars') {
          capturedSearchArgs = toolArgs
        }

        const result = await executeTool(toolName, toolArgs)

        allMessages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          content: result,
        })
      }
      // Continue loop for next model response
    } else {
      // Text response — we're done
      const reply = message.content || ''
      return {
        reply,
        searchArgs: capturedSearchArgs,
      }
    }
  }

  // Exceeded max iterations — return a fallback
  return {
    reply: 'I had trouble processing your request. Please try again.',
    searchArgs: capturedSearchArgs,
  }
}
