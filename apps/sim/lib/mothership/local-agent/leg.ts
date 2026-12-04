import Anthropic from '@anthropic-ai/sdk'
import { createLogger } from '@sim/logger'
import { getErrorMessage } from '@sim/utils/errors'
import { generateId } from '@sim/utils/id'
import type { MothershipStreamV1UsageData } from '@/lib/mothership/generated/mothership-stream-v1'
import { createLocalAgentClient } from '@/lib/mothership/local-agent/client'
import { LOCAL_AGENT_MAX_TOKENS } from '@/lib/mothership/local-agent/config'
import { FrameWriter, framesAfterReceipt, SSE_DONE_LINE } from '@/lib/mothership/local-agent/frames'
import {
  isLocalAgentTool,
  localAgentTools,
  toToolDispatch,
} from '@/lib/mothership/local-agent/tools'
import { type LocalAgentTurn, saveTurn } from '@/lib/mothership/local-agent/turns'

const logger = createLogger('LocalAgentLeg')

const FALLBACK_BETA = 'server-side-fallback-2026-07-01'

/** A turn that keeps calling only tools it does not have is stopped rather than looped. */
const MAX_MODEL_CALLS_PER_LEG = 8

type ToolUse = Anthropic.Beta.BetaToolUseBlock

interface LegOutcome {
  kind: 'paused' | 'complete' | 'cancelled' | 'error'
}

const SSE_HEADERS = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }

function sseResponse(body: ReadableStream<Uint8Array>): Response {
  return new Response(body, { status: 200, headers: SSE_HEADERS })
}

/** Answers a re-attach from a finished leg's frames, sending only what the reader lacks. */
export function replayLegResponse(turn: LocalAgentTurn, receivedTextChars: number): Response {
  const leg = turn.lastLeg
  const lines = leg ? framesAfterReceipt(leg.frames, receivedTextChars - leg.textStart) : []
  const encoder = new TextEncoder()
  return sseResponse(
    new ReadableStream({
      start(controller) {
        for (const line of lines) controller.enqueue(encoder.encode(line))
        controller.enqueue(encoder.encode(SSE_DONE_LINE))
        controller.close()
      },
    })
  )
}

/**
 * Streams one leg of a turn: model calls until the model ends the turn or asks for tools Sim
 * executes, which closes the leg with `checkpoint_pause` for Sim to answer on resume.
 */
export function runLegResponse(
  turn: LocalAgentTurn,
  route: string,
  options: { emitSessionStart: boolean; signal?: AbortSignal | null }
): Response {
  const abort = new AbortController()
  const onCallerAbort = () => abort.abort()
  if (options.signal?.aborted) abort.abort()
  options.signal?.addEventListener('abort', onCallerAbort, { once: true })
  let settleLeg: () => void = () => {}
  turn.active = abort
  turn.legDone = new Promise<void>((resolve) => {
    settleLeg = resolve
  })
  turn.lastLeg = { route, frames: [], textStart: turn.textChars, finished: false }
  saveTurn(turn)

  return sseResponse(
    new ReadableStream<Uint8Array>({
      start(controller) {
        const writer = new FrameWriter(turn.streamId, turn.chatId, turn.seq, (chunk) => {
          try {
            controller.enqueue(chunk)
          } catch {}
        })
        if (turn.lastLeg) turn.lastLeg.frames = writer.frames
        if (options.emitSessionStart) writer.emit({ type: 'session', payload: { kind: 'start' } })
        void runLeg(turn, writer, abort.signal)
          .catch((error) => {
            logger.error('Local agent leg failed unexpectedly', {
              streamId: turn.streamId,
              error: getErrorMessage(error),
            })
          })
          .finally(() => {
            options.signal?.removeEventListener('abort', onCallerAbort)
            writer.done()
            turn.seq = writer.lastSeq
            if (turn.lastLeg) turn.lastLeg.finished = true
            turn.active = undefined
            saveTurn(turn)
            settleLeg()
            try {
              controller.close()
            } catch {}
          })
      },
      cancel() {
        abort.abort()
      },
    })
  )
}

async function runLeg(
  turn: LocalAgentTurn,
  writer: FrameWriter,
  signal: AbortSignal
): Promise<LegOutcome> {
  const emitText = (channel: 'assistant' | 'thinking', text: string) => {
    if (!text) return
    turn.textChars += text.length
    writer.emit({ type: 'text', payload: { channel, text } })
  }

  try {
    const client = createLocalAgentClient(turn.byokApiKey)
    for (let call = 0; call < MAX_MODEL_CALLS_PER_LEG; call++) {
      const message = await streamModelCall(client, turn, signal, emitText)
      turn.messages.push({ role: 'assistant', content: message.content })
      addUsage(turn, message)

      if (message.stop_reason === 'pause_turn') continue
      if (message.stop_reason === 'refusal') {
        return emitError(writer, {
          message: 'Claude declined to continue this request.',
          code: 'refusal',
        })
      }
      if (message.stop_reason === 'model_context_window_exceeded') {
        return emitError(writer, {
          message: 'This conversation is too long for the model. Start a new chat to continue.',
          code: 'context_window_exceeded',
        })
      }
      if (message.stop_reason !== 'tool_use') return emitComplete(writer, turn, 'complete')

      const toolUses = message.content.filter(
        (block): block is ToolUse => block.type === 'tool_use'
      )
      const unknown = toolUses.filter((use) => !isLocalAgentTool(use.name))
      const dispatchable = toolUses.filter((use) => isLocalAgentTool(use.name))
      turn.pendingErrors = unknown.map((use) => ({
        type: 'tool_result',
        tool_use_id: use.id,
        is_error: true,
        content: `Tool ${use.name} is not available in this deployment.`,
      }))
      if (dispatchable.length === 0) {
        turn.messages.push({ role: 'user', content: turn.pendingErrors })
        turn.pendingErrors = []
        continue
      }
      return pauseForTools(writer, turn, dispatchable)
    }
    return emitError(writer, {
      message: 'The assistant stopped after too many attempts to use unavailable tools.',
      code: 'tool_loop',
    })
  } catch (error) {
    if (signal.aborted) return emitComplete(writer, turn, 'cancelled')
    logger.warn('Local agent model call failed', {
      streamId: turn.streamId,
      error: getErrorMessage(error),
    })
    return emitError(writer, describeApiError(error))
  }
}

async function streamModelCall(
  client: Anthropic,
  turn: LocalAgentTurn,
  signal: AbortSignal,
  emitText: (channel: 'assistant' | 'thinking', text: string) => void
): Promise<Anthropic.Beta.BetaMessage> {
  const stream = client.beta.messages.stream(
    {
      model: turn.model,
      max_tokens: LOCAL_AGENT_MAX_TOKENS,
      system: turn.system,
      tools: localAgentTools(),
      messages: turn.messages,
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: turn.effort },
      cache_control: { type: 'ephemeral' },
      betas: [FALLBACK_BETA],
      fallbacks: 'default',
    },
    { signal }
  )
  for await (const event of stream) {
    if (event.type !== 'content_block_delta') continue
    if (event.delta.type === 'text_delta') emitText('assistant', event.delta.text)
    else if (event.delta.type === 'thinking_delta') emitText('thinking', event.delta.thinking)
  }
  return stream.finalMessage()
}

function pauseForTools(writer: FrameWriter, turn: LocalAgentTurn, uses: ToolUse[]): LegOutcome {
  for (const use of uses) {
    const input =
      use.input && typeof use.input === 'object' ? (use.input as Record<string, unknown>) : {}
    const dispatch = toToolDispatch(use.name, input, turn.workspaceId)
    writer.emit({
      type: 'tool',
      payload: {
        phase: 'call',
        toolCallId: use.id,
        toolName: dispatch.toolName,
        ...(dispatch.execName ? { execName: dispatch.execName } : {}),
        executor: 'sim',
        mode: 'async',
        arguments: dispatch.arguments,
      },
    })
  }
  turn.pending = uses.map((use) => ({ id: use.id, name: use.name }))
  writer.emit({
    type: 'run',
    payload: {
      kind: 'checkpoint_pause',
      checkpointId: generateId(),
      executionId: generateId(),
      runId: turn.runId,
      pendingToolCallIds: turn.pending.map((call) => call.id),
    },
  })
  return { kind: 'paused' }
}

function addUsage(turn: LocalAgentTurn, message: Anthropic.Beta.BetaMessage): void {
  const usage = message.usage
  turn.usage = {
    model: message.model,
    input_tokens: (turn.usage.input_tokens ?? 0) + usage.input_tokens,
    output_tokens: (turn.usage.output_tokens ?? 0) + usage.output_tokens,
    cache_creation_input_tokens:
      (turn.usage.cache_creation_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
    cache_read_input_tokens:
      (turn.usage.cache_read_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
  }
}

function emitComplete(
  writer: FrameWriter,
  turn: LocalAgentTurn,
  status: 'complete' | 'cancelled'
): LegOutcome {
  const usage: MothershipStreamV1UsageData = {
    ...turn.usage,
    total_tokens: (turn.usage.input_tokens ?? 0) + (turn.usage.output_tokens ?? 0),
  }
  writer.emit({ type: 'complete', payload: { status, usage } })
  return { kind: status === 'complete' ? 'complete' : 'cancelled' }
}

function emitError(
  writer: FrameWriter,
  error: { message: string; code: string; displayMessage?: string }
): LegOutcome {
  writer.emit({
    type: 'error',
    payload: {
      message: error.message,
      code: error.code,
      displayMessage: error.displayMessage ?? error.message,
      provider: 'anthropic',
    },
  })
  return { kind: 'error' }
}

/** A user-facing reason for a failed model call; key material never reaches the message. */
function describeApiError(error: unknown): { message: string; code: string } {
  if (error instanceof Anthropic.AuthenticationError) {
    return {
      message: 'The Anthropic API key was rejected. Check ANTHROPIC_API_KEY_1.',
      code: 'auth',
    }
  }
  if (error instanceof Anthropic.PermissionDeniedError) {
    return { message: 'The Anthropic API key may not use this model.', code: 'permission' }
  }
  if (error instanceof Anthropic.RateLimitError) {
    return { message: 'Anthropic rate limit reached. Try again in a moment.', code: 'rate_limited' }
  }
  if (error instanceof Anthropic.BadRequestError) {
    return { message: `Anthropic rejected the request: ${error.message}`, code: 'bad_request' }
  }
  if (error instanceof Anthropic.APIError && error.status === 529) {
    return { message: 'Anthropic is overloaded right now. Try again shortly.', code: 'overloaded' }
  }
  if (error instanceof Anthropic.APIError) {
    return { message: `Anthropic API error (${error.status ?? 'network'}).`, code: 'api_error' }
  }
  if (error instanceof Error && error.message.includes('No API keys configured')) {
    return {
      message: 'No Anthropic API key is configured. Set ANTHROPIC_API_KEY_1.',
      code: 'no_key',
    }
  }
  return { message: 'The assistant failed to respond. Try again.', code: 'internal' }
}
