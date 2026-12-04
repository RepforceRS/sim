/**
 * One real leg against the Anthropic Messages API, with the exact request the local agent sends
 * on every Chat turn: the full Sim tool set, the frozen system prompt, adaptive thinking, effort
 * and server-side fallbacks. The integration suite's stand-in API accepts any body, so only a
 * real call proves the API accepts every tool schema and request option.
 *
 * Enable with `LOCAL_AGENT_LIVE=1` and `ANTHROPIC_API_KEY_1` set (in `apps/sim/.env`), plus
 * `MOTHERSHIP_LOCAL_AGENT_ANTHROPIC_WORKSPACE_ID` when that key is not workspace-scoped. Costs
 * one short model call.
 */
import { setEnv } from '@sim/testing/mocks/env.mock'
import { generateId } from '@sim/utils/id'
import { describe, expect, it } from 'vitest'
import { localAgentEffort, localAgentModel } from '@/lib/mothership/local-agent/config'
import { runLegResponse } from '@/lib/mothership/local-agent/leg'
import { buildSystemPrompt, buildUserTurn } from '@/lib/mothership/local-agent/prompt'
import { localAgentTools } from '@/lib/mothership/local-agent/tools'
import type { LocalAgentTurn } from '@/lib/mothership/local-agent/turns'

const liveEnabled = process.env.LOCAL_AGENT_LIVE === '1' && Boolean(process.env.ANTHROPIC_API_KEY_1)
const CASE_TIMEOUT_MS = 180_000

interface Frame {
  type: string
  payload: Record<string, unknown>
}

function parseFrames(body: string): Frame[] {
  return body
    .split('\n\n')
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.startsWith('data: ') && chunk !== 'data: [DONE]')
    .map((chunk) => JSON.parse(chunk.slice('data: '.length)) as Frame)
}

describe.skipIf(!liveEnabled)('local agent request against the real Anthropic API', () => {
  it(
    'streams a complete answer for the full tool set and request options',
    async () => {
      setEnv({
        ANTHROPIC_API_KEY_1: process.env.ANTHROPIC_API_KEY_1,
        MOTHERSHIP_LOCAL_AGENT_ANTHROPIC_WORKSPACE_ID:
          process.env.MOTHERSHIP_LOCAL_AGENT_ANTHROPIC_WORKSPACE_ID,
      })
      const streamId = generateId()
      const turn: LocalAgentTurn = {
        streamId,
        runId: generateId(),
        userId: generateId(),
        model: localAgentModel(),
        effort: localAgentEffort('low'),
        system: buildSystemPrompt(undefined),
        messages: [
          {
            role: 'user',
            content: buildUserTurn({
              message: 'Reply with the single word OK and nothing else. Do not use any tool.',
              userId: 'live-test',
              messageId: streamId,
            }),
          },
        ],
        seq: 0,
        textChars: 0,
        pending: [],
        pendingErrors: [],
        usage: {},
      }
      expect(localAgentTools().length).toBeGreaterThan(5)

      const response = runLegResponse(turn, '/api/mothership', { emitSessionStart: true })
      const frames = parseFrames(await response.text())

      const failure = frames.find((frame) => frame.type === 'error')
      expect(failure?.payload, JSON.stringify(failure?.payload)).toBeUndefined()
      const terminal = frames[frames.length - 1]
      expect(terminal.type).toBe('complete')
      expect(terminal.payload.status).toBe('complete')
      const answer = frames
        .filter((frame) => frame.type === 'text' && frame.payload.channel === 'assistant')
        .map((frame) => String(frame.payload.text))
        .join('')
      expect(answer.trim().toUpperCase()).toContain('OK')
    },
    CASE_TIMEOUT_MS
  )
})
