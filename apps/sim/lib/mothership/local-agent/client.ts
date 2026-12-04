import Anthropic from '@anthropic-ai/sdk'
import { getRotatingApiKey } from '@/lib/core/config/api-keys'
import { env } from '@/lib/core/config/env'
import { outboundFetch } from '@/lib/core/network/outbound-fetch.server'

const PROVIDER_MAX_RETRIES = 2

/**
 * A client on the platform's rotating Anthropic keys, or an enterprise BYOK key when given.
 * A platform key not scoped to an Anthropic workspace must name one on every request; a BYOK
 * key belongs to another Anthropic organization, so it never carries the platform's workspace.
 */
export function createLocalAgentClient(byokApiKey?: string): Anthropic {
  const workspaceId = env.MOTHERSHIP_LOCAL_AGENT_ANTHROPIC_WORKSPACE_ID
  return new Anthropic({
    apiKey: byokApiKey || getRotatingApiKey('anthropic'),
    maxRetries: PROVIDER_MAX_RETRIES,
    fetch: outboundFetch,
    ...(!byokApiKey && workspaceId
      ? { defaultHeaders: { 'anthropic-workspace-id': workspaceId } }
      : {}),
  })
}
