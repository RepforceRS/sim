import type Anthropic from '@anthropic-ai/sdk'
import { createLogger } from '@sim/logger'
import { generateId } from '@sim/utils/id'
import type { ChatRequest, ResumeRequest, ResumeResult } from '@/lib/mothership/generated/protocol'
import { localAgentEffort, localAgentModel } from '@/lib/mothership/local-agent/config'
import { SSE_DONE_LINE } from '@/lib/mothership/local-agent/frames'
import { loadChatHistory } from '@/lib/mothership/local-agent/history'
import { replayLegResponse, runLegResponse } from '@/lib/mothership/local-agent/leg'
import { buildSystemPrompt, buildUserTurn } from '@/lib/mothership/local-agent/prompt'
import { generateTitleResponse } from '@/lib/mothership/local-agent/title'
import { getTurn, type LocalAgentTurn, saveTurn } from '@/lib/mothership/local-agent/turns'

const logger = createLogger('LocalAgentRouter')

const CHAT_ROUTES: ReadonlySet<string> = new Set(['/api/mothership', '/api/copilot'])
const RESUME_ROUTE = '/api/tools/resume'
/** Accepted so callers that clean up worker-side state succeed; the local agent keeps none. */
const NO_OP_ROUTES: ReadonlySet<string> = new Set(['/api/tasks/cleanup', '/api/memories/cleanup'])

/** A tool result larger than this is cut before it reaches the model. */
const MAX_TOOL_RESULT_CHARS = 100_000

function notFound(): Response {
  return Response.json({ error: 'Not supported by the local agent' }, { status: 404 })
}

async function readJson(init: RequestInit | undefined): Promise<unknown> {
  if (typeof init?.body !== 'string') return undefined
  try {
    return JSON.parse(init.body)
  } catch {
    return undefined
  }
}

function receiptChars(body: { receivedTextChars?: unknown }): number {
  return typeof body.receivedTextChars === 'number' ? body.receivedTextChars : 0
}

/**
 * Answers one Sim → worker request in process. Only the worker paths a Chat turn uses are
 * served; the rest answer 404, which their callers already treat as "worker unavailable".
 */
export async function handleLocalAgentRequest(
  url: string,
  init: RequestInit | undefined
): Promise<Response> {
  const path = new URL(url).pathname
  if (path === '/healthz') return new Response(null, { status: 200 })
  const body = await readJson(init)
  const signal = init?.signal ?? null

  if (CHAT_ROUTES.has(path)) return startChatTurn(path, body as ChatRequest | undefined, signal)
  if (path === RESUME_ROUTE) return resumeTurn(body as ResumeRequest | undefined, signal)
  if (path === '/api/generate-chat-title') return generateTitleResponse(body)
  if (path === '/api/streams/explicit-abort') return explicitAbort(body)
  if (path === '/api/streams/steer') {
    return Response.json({ error: 'Steering is not supported by the local agent' }, { status: 409 })
  }
  if (NO_OP_ROUTES.has(path)) return Response.json({})
  return notFound()
}

async function startChatTurn(
  route: string,
  request: ChatRequest | undefined,
  signal: AbortSignal | null
): Promise<Response> {
  if (!request || typeof request.message !== 'string' || !request.message.trim()) {
    return Response.json({ error: 'A chat request needs a message' }, { status: 400 })
  }
  const streamId = request.messageId || generateId()

  const existing = getTurn(streamId)
  if (existing) {
    // The same messageId again is a re-attach: answer from what the turn already produced,
    // but only to the user and chat that started it.
    if (existing.userId !== request.userId || existing.chatId !== request.chatId) {
      logger.warn('Local agent re-attach refused for another user or chat', { streamId })
      return Response.json({ error: 'This message id belongs to another turn' }, { status: 409 })
    }
    await existing.legDone
    return replayLegResponse(existing, receiptChars(request))
  }

  const history = request.chatId ? await loadChatHistory(request.chatId, request.messageId) : []
  const turn: LocalAgentTurn = {
    streamId,
    runId: generateId(),
    userId: request.userId,
    chatId: request.chatId,
    workspaceId: request.workspaceId,
    model: localAgentModel(),
    effort: localAgentEffort(request.effort),
    byokApiKey: request.byokApiKey,
    system: buildSystemPrompt(
      (request as ChatRequest & { systemPromptOverride?: string }).systemPromptOverride
    ),
    messages: [...history, { role: 'user', content: buildUserTurn(request) }],
    seq: 0,
    textChars: 0,
    pending: [],
    pendingErrors: [],
    usage: {},
  }
  logger.info('Local agent turn started', {
    streamId,
    chatId: request.chatId,
    historyMessages: history.length,
  })
  return runLegResponse(turn, route, { emitSessionStart: true, signal })
}

function toolResultContent(result: ResumeResult | undefined): string {
  if (!result) return 'The tool produced no result.'
  const data = result.data
  const text = typeof data === 'string' ? data : JSON.stringify(data ?? null)
  if (text.length <= MAX_TOOL_RESULT_CHARS) return text
  return `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n[truncated: ${text.length - MAX_TOOL_RESULT_CHARS} more characters]`
}

async function resumeTurn(
  request: ResumeRequest | undefined,
  signal: AbortSignal | null
): Promise<Response> {
  if (!request || typeof request.streamId !== 'string' || !Array.isArray(request.results)) {
    return Response.json({ error: 'A resume request needs streamId and results' }, { status: 400 })
  }
  const turn = getTurn(request.streamId)
  if (!turn) return lostTurnResponse(request.streamId)

  if (turn.pending.length === 0) {
    // A repeated resume whose results were already applied re-attaches to its leg.
    await turn.legDone
    return replayLegResponse(turn, receiptChars(request))
  }

  const byId = new Map(request.results.map((result) => [result.callId, result]))
  const results: Anthropic.Beta.BetaToolResultBlockParam[] = turn.pending.map((call) => {
    const result = byId.get(call.id)
    return {
      type: 'tool_result',
      tool_use_id: call.id,
      content: toolResultContent(result),
      ...(result?.success === false || !result ? { is_error: true } : {}),
    }
  })
  turn.messages.push({ role: 'user', content: [...results, ...turn.pendingErrors] })
  turn.pending = []
  turn.pendingErrors = []
  if (request.byokApiKey) turn.byokApiKey = request.byokApiKey
  saveTurn(turn)
  return runLegResponse(turn, RESUME_ROUTE, { emitSessionStart: false, signal })
}

/**
 * The turn's state lives in this process only; a resume that reaches a process without it
 * (a restart mid-turn) ends the turn with a clear error instead of a silent hang.
 */
function lostTurnResponse(streamId: string): Response {
  logger.warn('Local agent resume for an unknown turn', { streamId })
  const frame = {
    v: 1,
    type: 'error',
    seq: Date.now(),
    ts: new Date().toISOString(),
    stream: { streamId },
    payload: {
      message: 'This turn was interrupted by a server restart. Send your message again.',
      code: 'turn_lost',
      provider: 'anthropic',
    },
  }
  return new Response(`data: ${JSON.stringify(frame)}\n\n${SSE_DONE_LINE}`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

async function explicitAbort(body: unknown): Promise<Response> {
  const messageId =
    body && typeof body === 'object' ? (body as { messageId?: unknown }).messageId : undefined
  const turn = typeof messageId === 'string' ? getTurn(messageId) : undefined
  const stopped = Boolean(turn?.active)
  turn?.active?.abort()
  if (turn) await turn.legDone
  return Response.json({ stopped, settled: true })
}
