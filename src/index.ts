import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import { chat } from './chat/qwenChat'
import { resolveSearchIds } from './db/carQueries'
import type OpenAI from 'openai'

// Keep the process alive on unexpected errors instead of crashing
process.on('uncaughtException', (err) => {
  console.error('[Server] Uncaught exception (server kept alive):', err)
})
process.on('unhandledRejection', (reason) => {
  console.error('[Server] Unhandled rejection (server kept alive):', reason)
})

const app = express()

app.use(cors({
  origin: ['http://localhost:5173', 'http://127.0.0.1:5173'],
}))
app.use(express.json())

app.get('/health', (_req, res) => {
  res.json({ ok: true })
})

app.post('/chat', async (req, res) => {
  try {
    const { message, history = [], locale = 'en', model } = req.body as {
      message?: string
      history?: OpenAI.Chat.ChatCompletionMessageParam[]
      locale?: string
      model?: string
    }

    if (!message || typeof message !== 'string') {
      res.status(400).json({ error: 'message is required' })
      return
    }

    const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
      ...history,
      { role: 'user', content: message },
    ]

    const result = await chat(messages, locale, model)

    let resolvedIds: { brand_id?: number; model_id?: number } = {}
    if (result.searchArgs) {
      try {
        resolvedIds = await resolveSearchIds(
          result.searchArgs.brand_name as string | undefined,
          result.searchArgs.model_name as string | undefined
        )
      } catch (err) {
        console.error('[resolveSearchIds] failed:', err)
      }
    }

    res.json({
      reply: result.reply,
      filters: result.searchArgs
        ? { ...result.searchArgs, ...resolvedIds }
        : null,
    })
  } catch (err) {
    console.error('Chat error:', err)
    res.status(500).json({ error: 'Internal server error' })
  }
})

const PORT = parseInt(process.env.PORT || '3001', 10)
app.listen(PORT, () => {
  console.log(`MCP server running on :${PORT}`)
})
