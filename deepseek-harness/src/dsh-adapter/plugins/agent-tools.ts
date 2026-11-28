import { readFile } from 'node:fs/promises';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-tools';
import type { AgentCore } from 'alibabacloud-agentcore-sdk';
import type { MCPClient } from 'alibabacloud-agentcore-sdk/mcp';
import { JsonRpcLineTransport } from '@deepseek-ai/dsh-sdk-protocol';
import { allowsCaller, parseAgentTools } from '../tool-config.js';

export const name = 'agent-tools';
export const inject = ['agents', 'tools'];
export function apply(ctx: Context) {
  const config = parseAgentTools(process.env.DSH_AGENT_TOOLS);
  const servers = new Map(config.mcp.map(binding => [binding.server, binding]));
  const allow = config.skill ? ['skill'] : [];
  if (servers.size) {
    allow.push('mcporter');
    let core: Promise<AgentCore> | undefined;
    const clients = new Map<string, MCPClient>();
    const notifications = new JsonRpcLineTransport(process.stdin, process.stdout);
    ctx.effect(() => async () => { await Promise.all([...clients.values()].map(c => c.close())); await (await core)?.close(); });
    ctx.tools.register({
      name: 'mcporter',
      description: 'Use servers to list bound MCP servers, tools to discover allowed tool schemas on a server, and call with an exact tool name and its arguments.',
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['servers', 'tools', 'call'] },
        server: { type: 'string' }, tool: { type: 'string' }, args: { type: 'object', additionalProperties: true },
      }, required: ['action'], additionalProperties: false },
      output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(input, execution) {
        const { action, server, tool, args = {} } = input as { action: string; server?: string; tool?: string; args?: Record<string, unknown> };
        const path = process.env.DSH_MCP_ACCESSOR_FILE;
        const caller = path ? JSON.parse(await readFile(path, 'utf8')) : { user: false, owner: '' };
        if (action === 'servers') return config.mcp.filter(b => allowsCaller(b, caller)).map(b => b.server);
        const binding = servers.get(server ?? '');
        if (!binding) throw new Error('MCP server is not allowed');
        const audit = (outcome: string) => {
          if (caller.session) notifications.notify('agentcore.mcp.audit', { sessionId: caller.session, server: binding.server,
            tool: binding.tools.includes(tool ?? '') ? tool : undefined, action: action === 'call' ? 'call' : 'tools', outcome });
        };
        if (!allowsCaller(binding, caller)) { audit('user_denied'); throw new Error('MCP server is not allowed'); }
        if (action !== 'tools' && action !== 'call') throw new Error('Invalid MCP action');
        if (action === 'call' && (!tool || !binding.tools.includes(tool))) throw new Error('MCP tool is not allowed');
        const { signal } = execution;
        const invoke = async () => {
          const sdk = () => core ??= import('alibabacloud-agentcore-sdk').then(({ AgentCore }) => AgentCore.auto());
          let client: MCPClient;
          if (binding.url) {
            client = clients.get(binding.server) ?? (await sdk()).directMCP({ url: binding.url, transport: 'streamable-http' });
            clients.set(binding.server, client);
          } else if (binding.resource) {
            const { MCPClient } = await import('alibabacloud-agentcore-sdk/mcp');
            const { loadAgentConfig } = await import('alibabacloud-agentcore-sdk/runtime');
            client = clients.get(binding.server) ?? MCPClient.platform(await loadAgentConfig(process.env.AGENTCORE_CONFIG_PATH), binding.resource);
            clients.set(binding.server, client);
          } else {
            client = await (await sdk()).mcp(binding.server);
          }
          if (action === 'tools') {
            return (await client.listTools({ signal })).filter(t => binding.tools.includes(t.name))
              .map(t => ({ name: t.name, description: t.description, inputSchema: t.parameters }));
          }
          const result = await client.callTool(tool!, args, { signal });
          if (result.isError) throw new Error('MCP call failed');
          audit('succeeded');
          return result.structuredContent === undefined ? { content: result.content } :
            { content: result.content, structuredContent: result.structuredContent };
        };
        try {
          if (binding.url) return await invoke();
          const { RequestContext, useContext } = await import('alibabacloud-agentcore-sdk/runtime');
          const { user, wat } = caller;
          if (user && !wat) throw new Error('User-scoped MCP requires gateway WAT');
          const context = new RequestContext(wat ? { 'x-agentcore-accessor-wat': wat } : {}, signal);
          try { return await useContext(context, invoke); } finally { await context.close(); }
        } catch {
          audit(caller.user && !caller.wat && !binding.url ? 'missing_user_wat' : 'request_failed');
          signal?.throwIfAborted();
          throw new Error('MCP request failed for ' + binding.server);
        }
      },
    });
  }
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.tools.restrict({ allow });
    return undefined;
  });
  ctx.tools.guard(call => allow.includes(call.name) ? undefined : 'Tool is not allowed by this Agent');
}
