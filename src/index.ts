import 'dotenv/config'
import express from 'express'
import cors from 'cors'
import { handleChatRequest } from './chat/handleChatRequest'
import { runWebSearch } from './search/pipeline'
import { sanitizeSearchTarget } from './search/searchTarget'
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

    const { reply, filters, cars, webSearch } = await handleChatRequest(messages, locale, model)

    res.json({ reply, filters, cars, webSearch })
  } catch (err) {
    console.error('Chat error:', err)
    res.status(500).json({ error: 'Internal server error' })
  }
})

// Tier 2 of the AI search: open-web listings from marketplaces outside the
// local carstat mirror. Called by the frontend with the `webSearch.target`
// returned from /chat, after the local results are already on screen.
app.post('/chat/web', async (req, res) => {
  try {
    const { target: rawTarget, locale = 'en', model } = req.body as {
      target?: unknown
      locale?: string
      model?: string
    }
    const target = sanitizeSearchTarget(rawTarget, locale)
    if (!target) {
      res.status(400).json({ error: 'target with make is required' })
      return
    }

    const result = await runWebSearch(target, { model })
    res.json({ status: result.status, cars: result.cars, fromCache: result.fromCache })
  } catch (err) {
    console.error('Web search error:', err)
    res.status(500).json({ error: 'Internal server error' })
  }
})

const PORT = parseInt(process.env.PORT || '3001', 10)
app.listen(PORT, () => {
  console.log(`MCP server running on :${PORT}`)
})
