// 回归测试：思考模式（reasoning_content）必须原样回传
//
// 复现用户遇到的 400：
//   {"error":{"message":"The `reasoning_content` in the thinking mode must be passed back to the API.",...}}
// 场景一（严格服务商）：只要历史里带 tool_calls 的 assistant 消息缺 reasoning_content 就 400。
// 场景二（反向服务商）：只要请求里出现 reasoning_content 就 400（官方 DeepSeek 的规则）。
//
// 运行：npx esbuild test/reasoning.test.ts --bundle --platform=node --format=esm \
//        --packages=external --outfile=test/.build/reasoning.test.mjs && node test/.build/reasoning.test.mjs

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAgent } from '../src/agent/engine.js'
import { streamCompletion, type ChatMessage } from '../src/llm.js'

let failures = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    console.log(`  ✓ ${name}`)
  } else {
    failures++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

async function readBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(c as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    return { __raw: text }
  }
}

function sse(res: ServerResponse, events: unknown[]): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function reject(res: ServerResponse, message: string): void {
  res.writeHead(400, { 'Content-Type': 'application/json' })
  res.end(
    JSON.stringify({ error: { message, type: 'invalid_request_error', param: null, code: 'invalid_request_error' } }),
  )
}

/** 判断某条 assistant 消息是否是「带 tool_calls 但缺 reasoning_content」。 */
function missingReasoning(messages: any[]): boolean {
  return messages.some(
    m => m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0 && m.reasoning_content === undefined,
  )
}

/** 场景一：思考模式严格服务商。 */
async function testStrictProvider(): Promise<void> {
  console.log('场景一：思考模式要求回传 reasoning_content')
  const seen: { requests: number; secondRequestHadReasoning: boolean; toolCallsMatch: boolean } = {
    requests: 0,
    secondRequestHadReasoning: false,
    toolCallsMatch: true,
  }

  const server = createServer(async (req, res) => {
    const body = await readBody(req)
    seen.requests++
    const messages: any[] = body.messages ?? []

    // 严格校验：带 tool_calls 的 assistant 必须回传 reasoning_content
    if (missingReasoning(messages)) {
      reject(res, 'The `reasoning_content` in the thinking mode must be passed back to the API.')
      return
    }

    const last = messages[messages.length - 1]
    if (last?.role === 'tool') {
      // 第二轮：模型看到了工具结果 —— 检查上一轮 assistant 的思维链是否原样回来了
      const assistant = [...messages].reverse().find(m => m?.role === 'assistant' && m?.tool_calls?.length)
      seen.secondRequestHadReasoning = assistant?.reasoning_content === '需要先看一下目录内容。'
      seen.toolCallsMatch = assistant?.tool_calls?.[0]?.id === 'call_turn1'
      sse(res, [
        { choices: [{ delta: { content: '目录已经看过了。' } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ])
      return
    }

    // 第一轮：吐思维链 + 一个工具调用
    sse(res, [
      { choices: [{ delta: { reasoning_content: '需要先看一下' } }] },
      { choices: [{ delta: { reasoning_content: '目录内容。' } }] },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_turn1',
                  type: 'function',
                  function: { name: 'list_dir', arguments: JSON.stringify({ path: '.' }) },
                },
              ],
            },
          },
        ],
      },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    ])
  })

  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as any).port
  const cwd = mkdtempSync(join(tmpdir(), 'reasoning-strict-'))

  const history: ChatMessage[] = [
    { role: 'system', content: `测试用；当前目录 ${cwd}` },
    { role: 'user', content: '看看当前目录' },
  ]
  const texts: string[] = []
  try {
    for await (const ev of runAgent(history, {
      apiKey: 'test',
      model: 'glm-5.2',
      baseURL: `http://127.0.0.1:${port}/v1`,
      provider: 'oceanus',
      maxSteps: 4,
      noCompact: true,
    })) {
      if (ev.type === 'text') texts.push(ev.content)
    }
    check('runAgent 走完两轮没有抛 400', true)
  } catch (e: any) {
    check('runAgent 走完两轮没有抛 400', false, e?.message ?? String(e))
  } finally {
    server.close()
  }

  check('一共只发了 2 次请求（没有浪费重试）', seen.requests === 2, `实际 ${seen.requests}`)
  check('第二轮把 reasoning_content 原样传回', seen.secondRequestHadReasoning)
  check('tool_calls 与 tool 结果配对未被破坏', seen.toolCallsMatch)
  check('最终交付了正文', texts.join('').includes('目录已经看过了'), JSON.stringify(texts))
  const assistant = history.find(m => m.role === 'assistant' && m.tool_calls?.length)
  check('思维链已写入历史', assistant?.reasoning_content === '需要先看一下目录内容。', String(assistant?.reasoning_content))
}

/** 场景二：反向——请求里带 reasoning_content 就 400（官方 DeepSeek 规则）。 */
async function testRejectingProvider(): Promise<void> {
  console.log('场景二：服务商禁止回传 reasoning_content（自动降级）')
  const seen = { requests: 0, strippedAfterRetry: false }
  const server = createServer(async (req, res) => {
    const body = await readBody(req)
    seen.requests++
    const messages: any[] = body.messages ?? []
    const withReasoning = messages.some(m => m?.reasoning_content !== undefined)

    if (withReasoning && seen.requests > 1) {
      // 一旦客户端学会去掉，后续请求就不该再带；带则照旧 400
      reject(res, 'Unrecognized request argument supplied: reasoning_content')
      return
    }
    if (withReasoning) {
      reject(res, 'Unrecognized request argument supplied: reasoning_content')
      return
    }
    seen.strippedAfterRetry = true
    sse(res, [
      { choices: [{ delta: { content: '好的' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ])
  })

  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as any).port

  const messages: ChatMessage[] = [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '上一轮', reasoning_content: '上一轮的思维链' },
    { role: 'user', content: '继续' },
  ]

  let text = ''
  try {
    const stream = streamCompletion(messages, {
      apiKey: 'test',
      model: 'deepseek-chat',
      baseURL: `http://127.0.0.1:${port}/v1`,
      provider: 'custom',
    })
    let r = await stream.next()
    while (!r.done) {
      if (r.value.type === 'text') text += r.value.delta
      r = await stream.next()
    }
    check('自动去掉 reasoning_content 后请求成功', true)
  } catch (e: any) {
    check('自动去掉 reasoning_content 后请求成功', false, e?.message ?? String(e))
  } finally {
    server.close()
  }

  check('确实重试了一次', seen.requests === 2, `实际 ${seen.requests}`)
  check('重试请求里已无 reasoning_content', seen.strippedAfterRetry)
  check('拿到了正文', text === '好的', JSON.stringify(text))
}

/** 场景三：本地 history 不被改动（不能因为发送策略而污染上下文）。 */
async function testHistoryNotMutated(): Promise<void> {
  console.log('场景三：发送策略不改动内存里的 history')
  const seen: { hadReasoning: boolean } = { hadReasoning: false }
  const server = createServer(async (req, res) => {
    const body = await readBody(req)
    seen.hadReasoning = (body.messages ?? []).some((m: any) => m?.reasoning_content === 'R')
    sse(res, [{ choices: [{ delta: { content: 'ok' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }])
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as any).port

  const messages: ChatMessage[] = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'a', reasoning_content: 'R' },
  ]
  try {
    const stream = streamCompletion(messages, {
      apiKey: 'test',
      model: 'm',
      baseURL: `http://127.0.0.1:${port}/v1`,
      provider: 'custom',
    })
    let r = await stream.next()
    while (!r.done) r = await stream.next()
  } finally {
    server.close()
  }
  check('默认把 reasoning_content 发出去了', seen.hadReasoning)
  check('原 history 对象未被子 agent/序列化逻辑删字段', messages[1].reasoning_content === 'R')
}

/** 场景四：老历史缺字段时的自愈——补空串重试（思考模式要求「每条 assistant 都带该字段」）。 */
async function testFillMissing(): Promise<void> {
  console.log('场景四：历史缺 reasoning_content 时自动补空串重试')
  const seen = { requests: 0, filledOnRetry: false }
  const server = createServer(async (req, res) => {
    const body = await readBody(req)
    seen.requests++
    const messages: any[] = body.messages ?? []
    const assistant = messages.find(m => m?.role === 'assistant' && m?.tool_calls?.length)
    if (assistant && assistant.reasoning_content === undefined) {
      reject(res, 'The `reasoning_content` in the thinking mode must be passed back to the API.')
      return
    }
    if (assistant && assistant.reasoning_content === '') seen.filledOnRetry = true
    sse(res, [{ choices: [{ delta: { content: 'ok' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }])
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  const port = (server.address() as any).port

  // 模拟「修复前」留下来的历史：assistant 带 tool_calls 但完全没有 reasoning_content
  const messages: ChatMessage[] = [
    { role: 'user', content: 'hi' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_dir', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'c1', content: '[]' },
  ]
  try {
    const stream = streamCompletion(messages, {
      apiKey: 'test',
      model: 'glm-5.2',
      baseURL: `http://127.0.0.1:${port}/v1`,
      provider: 'custom',
    })
    let r = await stream.next()
    while (!r.done) r = await stream.next()
    check('补空串后请求成功', true)
  } catch (e: any) {
    check('补空串后请求成功', false, e?.message ?? String(e))
  } finally {
    server.close()
  }
  check('确实重试了一次', seen.requests === 2, `实际 ${seen.requests}`)
  check('重试时缺失字段补成了空串', seen.filledOnRetry)
}

async function main(): Promise<void> {
  await testStrictProvider()
  await testRejectingProvider()
  await testHistoryNotMutated()
  await testFillMissing()
  console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
  process.exit(failures === 0 ? 0 : 1)
}

await main()
