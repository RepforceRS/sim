import type Anthropic from '@anthropic-ai/sdk'
import { db } from '@sim/db'
import { copilotMessages } from '@sim/db/schema'
import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm'
import {
  detoastedMessageContent,
  quoteChatTranscript,
  textMessageContent,
} from '@/lib/mothership/chat/text-transcript'

/** Older turns past either cap are dropped from the front; the model sees the recent ones. */
const MAX_HISTORY_MESSAGES = 80
const MAX_HISTORY_CHARS = 400_000

const TRANSCRIPT_ORDER = [
  sql`${copilotMessages.seq} asc nulls last`,
  asc(copilotMessages.createdAt),
  asc(copilotMessages.id),
]

interface HistoryEntry {
  role: 'user' | 'assistant'
  text: string
}

function toEntry(content: unknown): HistoryEntry | null {
  if (!content || typeof content !== 'object') return null
  const role = (content as { role?: unknown }).role
  if (role !== 'user' && role !== 'assistant') return null
  const line = quoteChatTranscript([content])
  const text = line.slice(`${role}:`.length).trim()
  return text ? { role, text } : null
}

/**
 * Caps the history from the front, then drops leading assistant turns: a request must open
 * with a user message.
 */
function capHistory(entries: HistoryEntry[]): HistoryEntry[] {
  let kept = entries.slice(-MAX_HISTORY_MESSAGES)
  let chars = kept.reduce((total, entry) => total + entry.text.length, 0)
  while (kept.length > 0 && chars > MAX_HISTORY_CHARS) {
    chars -= kept[0].text.length
    kept = kept.slice(1)
  }
  const firstUser = kept.findIndex((entry) => entry.role === 'user')
  return firstUser === -1 ? [] : kept.slice(firstUser)
}

/**
 * Earlier turns of a chat as plain text, from Sim's own transcript. Tool calls and thinking
 * are not replayed: Sim stores neither their outputs nor the thinking blocks, and dropping
 * every earlier thinking block is a permitted history shape. The current turn's user message
 * (`excludeMessageId`) is already persisted at admission, so it is left out here.
 */
export async function loadChatHistory(
  chatId: string,
  excludeMessageId: string | undefined
): Promise<Anthropic.Beta.BetaMessageParam[]> {
  const rows = await db
    .select({ content: textMessageContent(['role', 'content']) })
    .from(copilotMessages)
    .crossJoinLateral(detoastedMessageContent)
    .where(
      and(
        eq(copilotMessages.chatId, chatId),
        isNull(copilotMessages.deletedAt),
        ...(excludeMessageId ? [ne(copilotMessages.messageId, excludeMessageId)] : [])
      )
    )
    .orderBy(...TRANSCRIPT_ORDER)

  const entries = rows
    .map((row) => toEntry(row.content))
    .filter((entry): entry is HistoryEntry => entry !== null)
  return capHistory(entries).map((entry) => ({ role: entry.role, content: entry.text }))
}
