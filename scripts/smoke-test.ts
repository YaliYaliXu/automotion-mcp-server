const BASE_URL = 'http://localhost:3001'

interface TestCase {
  name: string
  messages: { message: string; history?: { role: string; content: string }[] }
  assert: (body: { reply: string; filters?: Record<string, unknown> | null }) => boolean
  assertDesc: string
}

const tests: TestCase[] = [
  {
    name: 'Test 1 — Vague query triggers clarifying question',
    messages: { message: 'I want a car' },
    assert: (b) => b.reply.includes('?') || b.reply.includes('？'),
    assertDesc: 'reply contains a question mark',
  },
  {
    name: 'Test 2 — Specific query returns filters',
    messages: { message: 'Show me SUVs under $20,000' },
    assert: (b) => b.filters != null,
    assertDesc: 'filters object is present',
  },
  {
    name: 'Test 3 — Chinese query responds in Chinese',
    messages: { message: '我想找一辆丰田' },
    assert: (b) => /[\u4e00-\u9fff]/.test(b.reply),
    assertDesc: 'reply contains Chinese characters',
  },
  {
    name: 'Test 4 — Two-turn clarification then search',
    messages: {
      message: 'SUV, budget around $15k',
      history: [
        { role: 'user', content: "I'm looking for a car" },
        { role: 'assistant', content: 'What type of car are you looking for?' },
      ],
    },
    assert: (b) => b.reply.length > 10,
    assertDesc: 'reply is non-trivial',
  },
  {
    name: 'Test 5 — No results graceful fallback',
    messages: { message: 'Ferrari under $5,000' },
    assert: (b) => b.reply.length > 0,
    assertDesc: 'reply is non-empty (graceful)',
  },
]

async function runTests() {
  let passed = 0
  let failed = 0

  for (const test of tests) {
    try {
      const res = await fetch(`${BASE_URL}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...test.messages, locale: 'en' }),
      })
      const body = await res.json() as { reply: string; filters?: Record<string, unknown> | null }
      const ok = test.assert(body)
      if (ok) {
        console.log(`✅ PASS  ${test.name}`)
        console.log(`        Reply preview: "${body.reply.substring(0, 80)}..."`)
        passed++
      } else {
        console.log(`❌ FAIL  ${test.name}`)
        console.log(`        Expected: ${test.assertDesc}`)
        console.log(`        Got reply: "${body.reply.substring(0, 80)}..."`)
        console.log(`        Filters: ${JSON.stringify(body.filters)}`)
        failed++
      }
    } catch (err) {
      console.log(`❌ ERROR ${test.name}: ${err}`)
      failed++
    }
  }

  console.log(`\n${passed}/${passed + failed} tests passed`)
  if (failed > 0) process.exit(1)
}

runTests()
