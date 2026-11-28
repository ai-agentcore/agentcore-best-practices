export interface MCPBinding {
  server: string;
  tools: string[];
  url?: string;
  allowedOwners?: string[];
  resource?: { name: string; mcpServerId: string; protocol: string; type: string; status: string };
}
export interface AgentTools {
  skill: boolean;
  mcp: MCPBinding[];
}

function objectWithKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).every(key => keys.includes(key));
}
function name(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(value);
}

export function parseAgentTools(raw?: string): AgentTools {
  if (raw === undefined) return { skill: true, mcp: [] };
  const config: unknown = JSON.parse(raw);
  if (!objectWithKeys(config, ['skill', 'mcp']) || typeof config.skill !== 'boolean' ||
      (config.mcp !== undefined && !Array.isArray(config.mcp))) throw new Error('Invalid DSH_AGENT_TOOLS: expected skill boolean and optional mcp array');
  const servers = new Set<string>();
  const mcp = (config.mcp ?? []).map((binding: unknown): MCPBinding => {
    if (!objectWithKeys(binding, ['server', 'tools', 'url', 'allowedOwners', 'resource']) || !name(binding.server) || servers.has(binding.server) ||
        !Array.isArray(binding.tools) || !binding.tools.length || !binding.tools.every(name)) {
      throw new Error('Invalid MCP binding: provide a unique server and explicit tool names');
    }
    servers.add(binding.server);
    if (binding.url !== undefined) {
      if (typeof binding.url !== 'string' || !URL.canParse(binding.url)) throw new Error('Invalid MCP URL');
      const url = new URL(binding.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid MCP URL');
    }
    const owners = binding.allowedOwners;
    if (owners !== undefined && (!Array.isArray(owners) || !owners.every(o => typeof o === 'string' && /^user-[a-f0-9]{64}$/.test(o)))) {
      throw new Error('Invalid MCP user allowlist');
    }
    let resource: MCPBinding['resource'];
    if (binding.resource !== undefined) {
      const r = binding.resource;
      if (binding.url || !objectWithKeys(r, ['name', 'mcpServerId', 'protocol', 'type', 'status']) ||
          r.name !== binding.server || typeof r.mcpServerId !== 'string' || !/^mcp-[a-zA-Z0-9-]+$/.test(r.mcpServerId) ||
          !name(r.protocol) || !name(r.type) || !name(r.status)) throw new Error('Invalid managed MCP descriptor');
      resource = { name: binding.server, mcpServerId: r.mcpServerId, protocol: r.protocol, type: r.type, status: r.status };
    }
    return { server: binding.server, tools: binding.tools, url: binding.url,
      ...(owners === undefined ? {} : { allowedOwners: owners }), ...(resource && { resource }) };
  });
  return { skill: config.skill, mcp };
}

export function allowsCaller(binding: MCPBinding, caller: { owner: string; user: boolean }) {
  return binding.allowedOwners === undefined || (caller.user && binding.allowedOwners.includes(caller.owner));
}
