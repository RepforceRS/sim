/**
 * Activation, model settings and the handler slot. Imported by `agent-url` and `fetchWorker`,
 * which half the app reaches, so it depends on env alone: the router (and through it the tool
 * executor and the executable tool registry) is registered into the slot at server start
 * instead of being imported from here.
 */
import { env, isTruthy } from '@/lib/core/config/env'

/**
 * The origin `getMothershipBaseURL` returns while the local agent serves Chat. `fetchWorker`
 * answers it in process; a caller that reaches it with a raw `fetch` fails fast, since the
 * `.invalid` TLD never resolves.
 */
export const LOCAL_AGENT_ORIGIN = 'http://local-anthropic-agent.invalid'

const LOCAL_AGENT_DEFAULT_MODEL = 'claude-opus-5-5'
export const LOCAL_AGENT_TITLE_MODEL = 'claude-haiku-5-5'
export const LOCAL_AGENT_MAX_TOKENS = 64_000

export type LocalAgentEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

const DEFAULT_EFFORT: LocalAgentEffort = 'high'
const EFFORTS: ReadonlySet<string> = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

/** Whether Chat is served by the in-process Anthropic agent instead of the hosted worker. */
export function isLocalAgentEnabled(): boolean {
  return isTruthy(env.MOTHERSHIP_LOCAL_AGENT)
}

export function isLocalAgentUrl(url: string): boolean {
  return url === LOCAL_AGENT_ORIGIN || url.startsWith(`${LOCAL_AGENT_ORIGIN}/`)
}

type LocalAgentHandler = (url: string, init: RequestInit) => Promise<Response>

const HANDLER_KEY = Symbol.for('sim.mothership.localAgent.handler')

/**
 * On `globalThis` because instrumentation and each route bundle can hold their own copy of
 * this module; the registration made at server start must be the one every route reads.
 */
type HandlerHolder = typeof globalThis & { [HANDLER_KEY]?: LocalAgentHandler }

/** Called once at server start (`instrumentation-node.ts`) while the local agent is enabled. */
export function registerLocalAgentHandler(handler: LocalAgentHandler): void {
  ;(globalThis as HandlerHolder)[HANDLER_KEY] = handler
}

export function localAgentHandler(): LocalAgentHandler | undefined {
  return (globalThis as HandlerHolder)[HANDLER_KEY]
}

export function localAgentModel(): string {
  return env.MOTHERSHIP_LOCAL_AGENT_MODEL ?? LOCAL_AGENT_DEFAULT_MODEL
}

/**
 * The turn's effort: the user's picker when it names a level the API accepts, else the
 * deployment default. Sim's `none` has no API equivalent and maps to `low`.
 */
export function localAgentEffort(requested: unknown): LocalAgentEffort {
  if (requested === 'none') return 'low'
  if (typeof requested === 'string' && EFFORTS.has(requested)) {
    return requested as LocalAgentEffort
  }
  return env.MOTHERSHIP_LOCAL_AGENT_EFFORT ?? DEFAULT_EFFORT
}
