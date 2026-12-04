import type Anthropic from '@anthropic-ai/sdk'
import { compareStrings } from '@sim/utils/string'
import { cliCommandToolName } from '@/lib/mothership/agent-cli/approval'
import { TOOL_CATALOG } from '@/lib/mothership/generated/tool-catalog-v1'
import { ensureHandlersRegistered, hasHandler } from '@/lib/mothership/tool-executor'

const SIM_CLI_TOOL_NAME = 'sim_cli'

/**
 * Handled tools the local agent still does not offer: the sandbox tools need a workbench the
 * hosted worker bootstraps, and `ffmpeg` runs inside that sandbox.
 */
const EXCLUDED_TOOLS: ReadonlySet<string> = new Set(['run_code', 'run_function', 'ffmpeg'])

const SIM_CLI_TOOL: Anthropic.Beta.BetaTool = {
  name: SIM_CLI_TOOL_NAME,
  description:
    'Run one Sim CLI command in the current workspace and return its exit code, stdout and stderr. ' +
    'Pass the argv after the program name, e.g. ["workflows", "list"], ["files", "read", "uploads/report.pdf"], ' +
    '["skills", "get", "<id>"]. Run ["--help"] or ["<command>", "--help"] to discover commands and flags. ' +
    'Use it for anything the dedicated tools do not cover.',
  input_schema: {
    type: 'object',
    properties: {
      args: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: 64,
        description: 'The CLI argv without the program name.',
      },
    },
    required: ['args'],
  },
}

function toInputSchema(parameters: unknown): Anthropic.Beta.BetaTool.InputSchema {
  if (parameters && typeof parameters === 'object' && !Array.isArray(parameters)) {
    return { ...(parameters as Record<string, unknown>), type: 'object' }
  }
  return { type: 'object', properties: {} }
}

let cachedTools: Anthropic.Beta.BetaTool[] | undefined

/**
 * The tools offered to the model: every Sim-routed catalog tool Sim has a handler for, plus
 * `sim_cli`, sorted by name. Most of the catalog is served through the CLI instead, so a tool
 * without a handler would only fail with "Tool not found". The set and its order never vary
 * within a deployment, which keeps the prompt cache and every thinking block's prefix stable.
 */
export function localAgentTools(): Anthropic.Beta.BetaTool[] {
  if (cachedTools) return cachedTools
  ensureHandlersRegistered()
  const catalogTools = Object.values(TOOL_CATALOG)
    .filter(
      (entry) =>
        entry.route === 'sim' &&
        !entry.internal &&
        !entry.hidden &&
        !EXCLUDED_TOOLS.has(entry.id) &&
        hasHandler(entry.id)
    )
    .map(
      (entry): Anthropic.Beta.BetaTool => ({
        name: entry.id,
        description: entry.description ?? entry.id,
        input_schema: toInputSchema(entry.parameters),
      })
    )
  const tools = [...catalogTools, SIM_CLI_TOOL].sort((a, b) => compareStrings(a.name, b.name))
  cachedTools = tools
  return tools
}

export function isLocalAgentTool(name: string): boolean {
  return localAgentTools().some((tool) => tool.name === name)
}

/** What Sim's call frame needs to display and dispatch one model tool call. */
interface LocalAgentToolDispatch {
  toolName: string
  execName?: string
  arguments: Record<string, unknown>
}

/**
 * Maps a model tool call to its Sim call frame. A CLI call carries the typed request Sim
 * executes beside the raw argv it displays, under the per-command name the UI titles.
 */
export function toToolDispatch(
  name: string,
  input: Record<string, unknown>,
  workspaceId: string | undefined
): LocalAgentToolDispatch {
  if (name !== SIM_CLI_TOOL_NAME) return { toolName: name, arguments: input }
  const argv = Array.isArray(input.args) ? input.args.map(String) : []
  const request = {
    ...(workspaceId ? { workspaceId } : {}),
    invocation: { kind: 'cli', argv },
  }
  return {
    toolName: cliCommandToolName(request) ?? SIM_CLI_TOOL_NAME,
    execName: SIM_CLI_TOOL_NAME,
    arguments: { args: argv, request },
  }
}
