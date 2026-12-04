import { deleteWorkspaceFixture, insertWorkspaceFixture } from '@sim/db/testing/workspace-fixtures'
/**
 * A Chat turn served by the in-process Anthropic agent, against real PostgreSQL and Redis through
 * the production checkpoint lifecycle, Sim's own tool execution and transcript reads. A local
 * HTTP server stands in for the Anthropic Messages API, so what is under test is everything on
 * Sim's side of that boundary: no request leaves for the hosted worker, tool calls round-trip
 * through `checkpoint_pause` and `/api/tools/resume`, and earlier turns ride the next request.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

interface AnthropicCall {
  body: Record<string, unknown>
}

type ScriptedReply = { kind: 'stream'; events: unknown[] } | { kind: 'status'; status: number }

const { inheritedEnv, anthropic } = await vi.hoisted(async () => {
  const { createServer } = await import('node:http')
  const anthropic = {
    calls: [] as AnthropicCall[],
    /** Replies to successive `POST /v1/messages`, in order. */
    replies: [] as ScriptedReply[],
    /** Paths requested other than `/v1/messages`. */
    otherPaths: [] as string[],
  }
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    // The beta endpoint the agent uses is `/v1/messages?beta=true`.
    if ((request.url ?? '').split('?')[0] !== '/v1/messages') {
      anthropic.otherPaths.push(request.url ?? '')
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end('{}')
      return
    }
    anthropic.calls.push({ body: JSON.parse(raw) })
    const reply = anthropic.replies.shift()
    if (!reply || reply.kind === 'status') {
      const status = reply?.status ?? 500
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({ type: 'error', error: { type: 'api_error', message: `status ${status}` } })
      )
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const event of reply.events) {
      const type = (event as { type: string }).type
      response.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    response.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  const keys = [
    'MOTHERSHIP_LOCAL_AGENT',
    'ANTHROPIC_API_KEY_1',
    'ANTHROPIC_BASE_URL',
    'SIM_AGENT_API_URL',
  ] as const
  const inheritedEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.MOTHERSHIP_LOCAL_AGENT = 'true'
  process.env.ANTHROPIC_API_KEY_1 = 'sk-ant-test-fixture'
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}`
  // Any request that still reached a hosted worker would land here and fail the turn.
  process.env.SIM_AGENT_API_URL = 'http://127.0.0.1:9'
  return { inheritedEnv, anthropic: Object.assign(anthropic, { server }) }
})

import { db } from '@sim/db'
import { copilotChats, copilotMessages, permissions, user, workspace } from '@sim/db/schema'
import { generateId } from '@sim/utils/id'
import { eq } from 'drizzle-orm'
import { closeRedisConnection } from '@/lib/core/config/redis'
import { chatPubSub } from '@/lib/mothership/chat-status'
import { LOCAL_AGENT_ORIGIN, registerLocalAgentHandler } from '@/lib/mothership/local-agent'
import { handleLocalAgentRequest } from '@/lib/mothership/local-agent/router'
import { runHeadlessCopilotLifecycle } from '@/lib/mothership/request/lifecycle/headless'
import { ResolvedSecretTraceRegistry } from '@/executor/utils/resolved-secret-trace-registry'

const userId = generateId()
const workspaceId = generateId()
const chatIds: string[] = []

function message(stopReason: string, content: unknown[], usage = { input_tokens: 10 }) {
  const events: unknown[] = [
    {
      type: 'message_start',
      message: {
        id: `msg_${generateId()}`,
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { ...usage, output_tokens: 0 },
      },
    },
  ]
  content.forEach((block, index) => {
    const typed = block as { type: string; text?: string; input?: unknown; thinking?: string }
    if (typed.type === 'text') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: typed.text },
      })
    } else if (typed.type === 'thinking') {
      events.push({
        type: 'content_block_start',
        index,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      })
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'thinking_delta', thinking: typed.thinking },
      })
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'signature_delta', signature: 'sig-fixture' },
      })
    } else {
      events.push({
        type: 'content_block_start',
        index,
        content_block: { ...typed, input: {} },
      })
      events.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(typed.input ?? {}) },
      })
    }
    events.push({ type: 'content_block_stop', index })
  })
  events.push({
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: 5 },
  })
  events.push({ type: 'message_stop' })
  return { kind: 'stream' as const, events }
}

async function newChat(history: Array<{ role: 'user' | 'assistant'; text: string }> = []) {
  const chatId = generateId()
  chatIds.push(chatId)
  await db
    .insert(copilotChats)
    .values({ id: chatId, userId, workspaceId, type: 'mothership', title: 'Local agent' })
  let seq = 0
  for (const entry of history) {
    const messageId = generateId()
    await db.insert(copilotMessages).values({
      chatId,
      messageId,
      role: entry.role,
      seq: seq++,
      content: { id: messageId, role: entry.role, content: entry.text },
    })
  }
  return { chatId, nextSeq: seq }
}

/** Persists the current user message the way admission does, then runs the turn. */
async function runTurn(chatId: string, nextSeq: number, text: string) {
  const messageId = generateId()
  await db.insert(copilotMessages).values({
    chatId,
    messageId,
    role: 'user',
    seq: nextSeq,
    content: { id: messageId, role: 'user', content: text },
  })
  return runHeadlessCopilotLifecycle(
    { message: text, userId, messageId, chatId, workspaceId, mode: 'agent' },
    {
      userId,
      workspaceId,
      chatId,
      simRequestId: messageId,
      workerRoute: '/api/mothership',
      interactive: false,
      autoExecuteTools: true,
      secretActorUserId: null,
      resolvedSecretTraceRegistry: new ResolvedSecretTraceRegistry(),
    }
  )
}

function toolNames(call: AnthropicCall): string[] {
  return (call.body.tools as Array<{ name: string }>).map((tool) => tool.name)
}

afterAll(async () => {
  await new Promise<void>((resolve) => anthropic.server.close(() => resolve()))
  for (const [key, value] of Object.entries(inheritedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('Chat served by the local Anthropic agent', () => {
  beforeAll(async () => {
    registerLocalAgentHandler(handleLocalAgentRequest)
    const now = new Date()
    await db.insert(user).values({
      id: userId,
      name: 'Local agent fixture',
      email: `${userId}@local-agent.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    await insertWorkspaceFixture(db, {
      id: workspaceId,
      name: 'Local agent fixture',
      ownerId: userId,
      billedAccountUserId: userId,
    })
    await db.insert(permissions).values({
      id: generateId(),
      userId,
      entityType: 'workspace',
      entityId: workspaceId,
      permissionType: 'admin',
    })
  })

  beforeEach(() => {
    anthropic.calls.length = 0
    anthropic.replies.length = 0
    anthropic.otherPaths.length = 0
  })

  afterAll(async () => {
    for (const chatId of chatIds) {
      await db.delete(copilotMessages).where(eq(copilotMessages.chatId, chatId))
      await db.delete(copilotChats).where(eq(copilotChats.id, chatId))
    }
    await db.delete(permissions).where(eq(permissions.userId, userId))
    await deleteWorkspaceFixture(db, eq(workspace.id, workspaceId))
    await db.delete(user).where(eq(user.id, userId))
    chatPubSub.dispose()
    await closeRedisConnection()
  })

  it('answers a text turn from the Anthropic API with Sim-executable tools only', async () => {
    const { chatId, nextSeq } = await newChat()
    anthropic.replies.push(
      message('end_turn', [
        { type: 'thinking', thinking: 'Greeting the user.' },
        { type: 'text', text: 'Olá! Como posso ajudar?' },
      ])
    )

    const result = await runTurn(chatId, nextSeq, 'Oi')

    expect(result.success).toBe(true)
    expect(result.content).toBe('Olá! Como posso ajudar?')
    expect(anthropic.calls).toHaveLength(1)
    const [call] = anthropic.calls
    expect(call.body.model).toBe('claude-opus-5-5')
    expect(call.body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    const names = toolNames(call)
    expect(names).toContain('sim_cli')
    expect(names).toContain('open_resource')
    expect(names).not.toContain('list_workspace_mcp_servers')
    expect(names).not.toContain('web_search')
    expect(names).not.toContain('respond')
    expect(anthropic.otherPaths).toEqual([])
  })

  it('replays earlier turns of the chat as history, without the current message twice', async () => {
    const { chatId, nextSeq } = await newChat([
      { role: 'user', text: 'Meu nome é Ana.' },
      { role: 'assistant', text: 'Prazer, Ana!' },
    ])
    anthropic.replies.push(message('end_turn', [{ type: 'text', text: 'Seu nome é Ana.' }]))

    const result = await runTurn(chatId, nextSeq, 'Qual é o meu nome?')

    expect(result.success).toBe(true)
    const messages = anthropic.calls[0].body.messages as Array<{ role: string; content: unknown }>
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(messages[0].content).toBe('Meu nome é Ana.')
    expect(messages[1].content).toBe('Prazer, Ana!')
    const current = JSON.stringify(messages[2].content)
    expect(current).toContain('Qual é o meu nome?')
    expect(current.split('Qual é o meu nome?')).toHaveLength(2)
  })

  it('runs a Sim tool the model calls and continues the turn with its result', async () => {
    const { chatId, nextSeq } = await newChat()
    anthropic.replies.push(
      message('tool_use', [
        { type: 'text', text: 'Vou verificar. ' },
        { type: 'tool_use', id: 'toolu_ws_1', name: 'list_workspaces', input: {} },
      ]),
      message('end_turn', [{ type: 'text', text: 'Você tem um workspace.' }])
    )

    const result = await runTurn(chatId, nextSeq, 'Quais workspaces eu tenho?')

    expect(result.success).toBe(true)
    expect(result.content).toContain('Você tem um workspace.')
    expect(anthropic.calls).toHaveLength(2)
    const resumed = anthropic.calls[1].body.messages as Array<{ role: string; content: unknown }>
    const assistantTurn = resumed[resumed.length - 2]
    expect(assistantTurn.role).toBe('assistant')
    const toolResults = resumed[resumed.length - 1].content as Array<Record<string, unknown>>
    expect(toolResults).toHaveLength(1)
    expect(toolResults[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu_ws_1' })
    // The model receives Sim's own execution result, flagged as an error exactly when Sim
    // reported a failure (this fixture has no organization, so discovery itself fails).
    const simResult = JSON.parse(String(toolResults[0].content)) as { success: boolean }
    expect(typeof simResult.success).toBe('boolean')
    expect(toolResults[0].is_error === true).toBe(!simResult.success)
    expect(result.toolCalls.map((call) => call.name)).toContain('list_workspaces')
  })

  it('answers a call to a tool the agent lacks without dispatching it to Sim', async () => {
    const { chatId, nextSeq } = await newChat()
    anthropic.replies.push(
      message('tool_use', [
        { type: 'tool_use', id: 'toolu_web_1', name: 'web_search', input: { query: 'x' } },
      ]),
      message('end_turn', [{ type: 'text', text: 'Não consigo pesquisar na web aqui.' }])
    )

    const result = await runTurn(chatId, nextSeq, 'Pesquise na web')

    expect(result.success).toBe(true)
    expect(result.content).toBe('Não consigo pesquisar na web aqui.')
    const followUp = anthropic.calls[1].body.messages as Array<{ content: unknown }>
    const toolResults = followUp[followUp.length - 1].content as Array<Record<string, unknown>>
    expect(toolResults[0]).toMatchObject({ tool_use_id: 'toolu_web_1', is_error: true })
    expect(result.toolCalls).toHaveLength(0)
  })

  it('refuses a re-attach to a turn under another user or chat, and replays it for its owner', async () => {
    const { chatId } = await newChat()
    anthropic.replies.push(message('end_turn', [{ type: 'text', text: 'Resposta privada.' }]))
    const messageId = generateId()
    const send = (body: Record<string, unknown>) =>
      handleLocalAgentRequest(`${LOCAL_AGENT_ORIGIN}/api/mothership`, {
        method: 'POST',
        body: JSON.stringify({ message: 'Oi', messageId, workspaceId, mode: 'agent', ...body }),
      })

    const owner = await send({ userId, chatId })
    expect(await owner.text()).toContain('Resposta privada.')

    const otherUser = await send({ userId: generateId(), chatId })
    expect(otherUser.status).toBe(409)
    expect(await otherUser.text()).not.toContain('Resposta privada.')
    const otherChat = await send({ userId, chatId: generateId() })
    expect(otherChat.status).toBe(409)

    const reattach = await send({ userId, chatId })
    expect(await reattach.text()).toContain('Resposta privada.')
    expect(anthropic.calls).toHaveLength(1)
  })

  it('fails the turn with a readable reason when the API key is rejected', async () => {
    const { chatId, nextSeq } = await newChat()
    anthropic.replies.push({ kind: 'status', status: 401 })

    const result = await runTurn(chatId, nextSeq, 'Oi')

    expect(result.success).toBe(false)
    expect(JSON.stringify(result.errors ?? result.error)).toContain('Anthropic API key')
  })
})
