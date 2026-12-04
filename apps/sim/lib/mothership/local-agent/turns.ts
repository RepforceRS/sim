import type Anthropic from '@anthropic-ai/sdk'
import { LRUCache } from 'lru-cache'
import type { MothershipStreamV1UsageData } from '@/lib/mothership/generated/mothership-stream-v1'
import type { LocalAgentEffort } from '@/lib/mothership/local-agent/config'
import type { RecordedFrame } from '@/lib/mothership/local-agent/frames'

/** One model tool call the turn is waiting on Sim to execute. */
export interface PendingToolCall {
  id: string
  name: string
}

/** The frames one leg wrote, kept to answer a re-attach of that same leg. */
interface LegRecord {
  route: string
  frames: RecordedFrame[]
  /** Text the turn had streamed before this leg began. */
  textStart: number
  finished: boolean
}

/**
 * Everything a turn needs across its legs. `messages` is append-only for the life of the
 * turn: it carries this turn's thinking blocks, whose signatures bind to the exact prefix.
 */
export interface LocalAgentTurn {
  streamId: string
  /** Stable across the turn's checkpoints. */
  runId: string
  /** Who started the turn: only this user, in this chat, may re-attach to it. */
  userId: string
  chatId?: string
  workspaceId?: string
  model: string
  effort: LocalAgentEffort
  byokApiKey?: string
  system: Anthropic.Beta.BetaTextBlockParam[]
  messages: Anthropic.Beta.BetaMessageParam[]
  seq: number
  textChars: number
  pending: PendingToolCall[]
  /** Results for calls to tools the agent lacks, sent beside the resumed tools' results. */
  pendingErrors: Anthropic.Beta.BetaToolResultBlockParam[]
  /** Summed over every model call of the turn; reported once, on the terminal frame. */
  usage: MothershipStreamV1UsageData
  lastLeg?: LegRecord
  /** The leg streaming right now, so an explicit abort can stop it. */
  active?: AbortController
  /** Settles when the current leg has written its last frame. */
  legDone?: Promise<void>
}

/**
 * A paused turn waits for its tools at most an hour (the long-running tool watchdog), so
 * entries outlive any legitimate resume; `max` is a memory backstop.
 */
const TURN_TTL_MS = 2 * 60 * 60 * 1000
const MAX_TURNS = 5_000

const TURNS_KEY = Symbol.for('sim.mothership.localAgent.turns')

type TurnStore = LRUCache<string, LocalAgentTurn>

/**
 * Held on `globalThis` so every module instance in the process (Next dev compiles route
 * bundles separately) sees one store: a Stop or a resume can arrive through another bundle.
 */
function store(): TurnStore {
  const holder = globalThis as typeof globalThis & { [TURNS_KEY]?: TurnStore }
  holder[TURNS_KEY] ??= new LRUCache<string, LocalAgentTurn>({ max: MAX_TURNS, ttl: TURN_TTL_MS })
  return holder[TURNS_KEY]
}

export function getTurn(streamId: string): LocalAgentTurn | undefined {
  return store().get(streamId)
}

export function saveTurn(turn: LocalAgentTurn): void {
  store().set(turn.streamId, turn)
}
