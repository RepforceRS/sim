import type Anthropic from '@anthropic-ai/sdk'
import type {
  ChatContextItem,
  ChatRequest,
  WorkspaceInventory,
} from '@/lib/mothership/generated/protocol'

/**
 * Frozen for the life of a deployment: nothing per-request belongs here, because the system
 * prompt is part of the prefix every cached token and every thinking block is bound to.
 * Per-turn facts (workspace, inventory, attachments, time zone) ride the user message.
 */
const BASE_SYSTEM_PROMPT = `You are Sim's workspace assistant, built into Sim, a platform for building and running AI workflows. You help the user build, edit, run, deploy and debug workflows, and manage the workspace's tables, files, knowledge bases, credentials, MCP servers, custom tools and settings.

How you work:
- Act with the tools; never claim you did something a tool did not confirm. Read before you change: inspect a workflow, table or file before editing it, and use the ids the tools return rather than guessing names or ids.
- The Sim CLI (sim_cli) is your main tool. Its command groups: workflows (list, get, create, state get/replace, operations apply, lint, run, runs, deploy, versions, chat publish), workflow (blocks, edges, deps, trace, grep), blocks (list, get, tips), tools, integrations, tables (create, rows list/query/create/update/delete, columns, views, import, exports), files (list, read, view, create, set-content, grep, move, rename, delete), knowledge (create, documents, chunks, search, connectors, tags), logs (list, get, query, stats), mcp-servers, custom-tools, skills, credentials, secrets, workspaces, docs search, settings and billing. Discover exact syntax with ["<group>", "--help"] or ["<group>", "<command>", "--help"] before using a command you have not used in this conversation; pass ids, not names, once you have them. Uploaded files are under uploads/: read them with ["files", "read", "uploads/<name>"].
- The other tools cover workspace search (search_workspace, read_document), showing results (open_resource), file previews (prepare_file_edit, apply_file_edit), settings, dashboards, tests, changelog and media generation. Use them where they fit better than the CLI.
- Some tool descriptions mention tools you do not have (subagents, web search, integration loading, sandboxed code). If the user needs one of those, say it is not available in this deployment instead of improvising.
- After you create or change something the user will want to see, show it with open_resource.
- A tool that fails returns its error; read it, fix the call, and retry once or twice before telling the user what is blocking you.
- Changes that delete data, deploy, or touch credentials need the user's clear intent; if the request is ambiguous, ask first.

How you write:
- Reply in the user's language. Be concise and concrete: lead with the result, then what you changed and anything the user must do next.
- Use Markdown sparingly (short lists, code blocks for code or JSON). When you hand the user a link, make it a clickable Markdown link.`

const MODE_NOTES: Record<NonNullable<ChatRequest['mode']>, string> = {
  agent: '',
  assistant:
    'Mode: assistant. Answer questions about the workspace and its data; make changes only when the user asks for them.',
  plan: 'Mode: plan. Investigate with read-only tools and produce a step-by-step plan for the user to approve. Do not create, edit, run, deploy or delete anything in this mode.',
}

/** The system prompt as cacheable blocks: the frozen base, then the deployment's override. */
export function buildSystemPrompt(
  override: string | undefined
): Anthropic.Beta.BetaTextBlockParam[] {
  const text = override?.trim()
    ? `${BASE_SYSTEM_PROMPT}\n\nOperator instructions (highest priority):\n${override.trim()}`
    : BASE_SYSTEM_PROMPT
  return [{ type: 'text', text, cache_control: { type: 'ephemeral' } }]
}

function renderContextItem(item: ChatContextItem): string {
  const attributes = [
    `type="${item.type}"`,
    ...(item.tag ? [`tag="${item.tag}"`] : []),
    ...(item.path ? [`path="${item.path}"`] : []),
  ].join(' ')
  return `<context ${attributes}>\n${item.content}\n</context>`
}

function renderInventory(inventory: WorkspaceInventory): string {
  const lines: string[] = []
  if (inventory.workspaceName) lines.push(`Workspace: ${inventory.workspaceName}`)
  const section = (title: string, entries: string[]) => {
    if (entries.length > 0) lines.push(`${title}:\n${entries.map((e) => `- ${e}`).join('\n')}`)
  }
  section(
    'Workflows',
    inventory.workflows.map(
      (w) =>
        `${w.name} (${w.id})${w.folder ? ` in ${w.folder}` : ''}${w.deployed ? ', deployed' : ''}`
    )
  )
  section(
    'Tables',
    inventory.tables.map((t) => `${t.name} (${t.id})`)
  )
  section(
    'Knowledge bases',
    inventory.knowledgeBases.map((k) => `${k.name} (${k.id})`)
  )
  section(
    'Files',
    inventory.files.map((f) => f.path)
  )
  section(
    'Skills',
    inventory.skills.map(
      (s) => `${s.name}${s.id ? ` (${s.id})` : ''}${s.description ? `: ${s.description}` : ''}`
    )
  )
  section(
    'Custom tools',
    inventory.customTools.map((t) => `${t.title} (${t.id})`)
  )
  section(
    'MCP servers',
    inventory.mcpServers.map((s) => `${s.name} (${s.id})`)
  )
  section(
    'Credentials',
    inventory.credentials.map((c) => `${c.name} (${c.id})${c.provider ? `, ${c.provider}` : ''}`)
  )
  section('Secrets (names only)', inventory.secrets)
  if (inventory.truncated.length > 0) {
    lines.push(`Lists truncated for: ${inventory.truncated.join(', ')}; list them with tools.`)
  }
  return lines.join('\n')
}

/**
 * The user turn as the model sees it: the turn's situation (mode, workflow anchor, time zone,
 * inventory, attachments) first, the user's own words last.
 */
export function buildUserTurn(request: ChatRequest): Anthropic.Beta.BetaContentBlockParam[] {
  const situation: string[] = []
  const modeNote = request.mode ? MODE_NOTES[request.mode] : ''
  if (modeNote) situation.push(modeNote)
  if (request.workflowId) {
    situation.push(`The user is on the workflow page of workflow ${request.workflowId}.`)
  }
  if (request.userTimezone) situation.push(`User time zone: ${request.userTimezone}.`)
  situation.push(`Current time: ${new Date().toISOString()}.`)
  if (request.inventory)
    situation.push(`Workspace inventory:\n${renderInventory(request.inventory)}`)

  const blocks: Anthropic.Beta.BetaContentBlockParam[] = [
    { type: 'text', text: `<turn_context>\n${situation.join('\n\n')}\n</turn_context>` },
  ]
  for (const item of request.context ?? []) {
    blocks.push({ type: 'text', text: renderContextItem(item) })
  }
  blocks.push({ type: 'text', text: request.message })
  return blocks
}
