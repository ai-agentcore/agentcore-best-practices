import { createHash } from 'node:crypto';
import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import type { Caller } from '../dsh-adapter/harness.js';

export class IdentityUnavailable extends Error {}
export class WorkloadIdentityError extends Error {}
export type Identify = (headers: Headers) => Promise<Caller>;

function required(env: NodeJS.ProcessEnv, name: string) {
  if (!env[name]?.trim()) throw new Error('Missing ' + name);
  return env[name]!.trim();
}

function header(headers: Headers, name: string, limit: number) {
  const value = headers.get(name);
  if (value !== null && (!/^[!-~]+$/.test(value) || value.includes(',') || value.length > limit)) {
    throw new Error('Invalid identity header');
  }
  return value ?? undefined;
}

function signingKeys(url: URL) {
  const keys = createRemoteJWKSet(url);
  return async (...args: Parameters<typeof keys>) => {
    try { return await keys(...args); }
    catch (error) {
      if (error instanceof errors.JWKSNoMatchingKey) throw error;
      throw new IdentityUnavailable();
    }
  };
}

function userOwner(workspace: string, issuer: string, subject: string) {
  return 'user-' + createHash('sha256').update(JSON.stringify([workspace, issuer, subject])).digest('hex');
}

function userPoolIdentity(env: NodeJS.ProcessEnv, workspace: string): Identify {
  const issuer = required(env, 'DSH_JWT_ISSUER');
  const audience = required(env, 'DSH_JWT_AUDIENCE');
  const url = new URL(required(env, 'DSH_JWT_JWKS_URI'));
  if (url.protocol !== 'https:' || url.username || url.password || new URL(issuer).protocol !== 'https:') throw new Error('Use HTTPS for the user pool');
  const keys = signingKeys(url);
  return async headers => {
    const jwt = header(headers, 'x-agentcore-accessor-jwt', 16384);
    if (!jwt || headers.has('x-agentcore-accessor-wat') || headers.has('x-agentcore-accessor-subjectid') ||
        (headers.has('x-agentcore-workspace-id') && headers.get('x-agentcore-workspace-id') !== workspace)) throw new Error('Invalid user credentials');
    const { payload } = await jwtVerify(jwt, keys, { algorithms: ['RS256'], issuer, audience,
      requiredClaims: ['sub', 'exp', 'iat', 'jti', 'login_sid', 'scope'] });
    if (typeof payload.sub !== 'string' || !/^[!-~]{1,1024}$/.test(payload.sub) || payload.sub.includes(',') ||
        typeof payload.iat !== 'number' || payload.iat > Date.now() / 1000 + 60 || typeof payload.jti !== 'string' || !payload.jti.trim() ||
        typeof payload.login_sid !== 'string' || !payload.login_sid.trim() || typeof payload.scope !== 'string' ||
        !payload.scope.split(' ').includes('openid') || 'at_hash' in payload) throw new Error('Expected a Workspace user access token');
    return { owner: userOwner(workspace, issuer, payload.sub), user: true };
  };
}

export function endpointIdentity(env = process.env): Identify {
  const mode = env.DSH_IDENTITY_MODE ?? 'single';
  if (mode === 'single') {
    const owner = required(env, 'DSH_OWNER_ID');
    return async headers => {
      if (headers.has('x-agentcore-accessor-jwt') || headers.has('x-agentcore-accessor-subjectid')) throw new Error('User identity mode required');
      return { owner, user: false, wat: header(headers, 'x-agentcore-accessor-wat', 16384) };
    };
  }
  const workspace = required(env, 'AGENTCORE_WORKSPACE_ID');
  if (mode === 'wat') {
    const fixedOwner = required(env, 'DSH_OWNER_ID');
    const arn = required(env, 'DSH_WAT_WORKLOAD_ARN');
    const workload = /^acs:agentidentity:[^:]+:([0-9]+):workloadidentitydirectory\/[^/]+\/workloadidentity\/([^/]+)$/.exec(arn);
    const jwks = new URL(required(env, 'DSH_WAT_JWKS_URI'));
    if (!workload || !workload[2].startsWith(workspace + '-agent-') || jwks.protocol !== 'https:' ||
        jwks.username || jwks.password || jwks.search || jwks.hash || jwks.pathname !== '/' + workload[1] + '/.well-known/wat-keys.json') {
      throw new Error('Invalid workload or JWKS configuration');
    }
    const keys = signingKeys(jwks);
    const pool = [env.DSH_JWT_ISSUER, env.DSH_JWT_AUDIENCE, env.DSH_JWT_JWKS_URI].some(v => v !== undefined)
      ? userPoolIdentity(env, workspace) : undefined;
    const verify: Identify = async headers => {
      const wat = header(headers, 'x-agentcore-accessor-wat', 65536);
      if (headers.has('x-agentcore-workspace-id') && headers.get('x-agentcore-workspace-id') !== workspace) throw new WorkloadIdentityError('Wrong workspace');
      if (headers.has('x-agentcore-accessor-jwt')) {
        if (!pool) throw new WorkloadIdentityError('User pool verification is not configured');
        const caller = await pool(headers);
        if (caller.owner === fixedOwner) throw new WorkloadIdentityError('Conflicting owner');
        if (env.DSH_MCP_EXCHANGE_USER_JWT === 'true') {
          caller.delegatedWat = async () => {
            const { exchangeUserToken } = await import('./mcp-identity.js');
            const token = await exchangeUserToken(headers.get('x-agentcore-accessor-jwt')!, workload[2], jwks.hostname);
            const delegated = await verify(new Headers({ 'x-agentcore-accessor-wat': token }));
            if (!delegated.user || delegated.owner !== caller.owner) throw new WorkloadIdentityError('Mismatched MCP caller');
            return token;
          };
        }
        return caller;
      }
      const subjectHeader = header(headers, 'x-agentcore-accessor-subjectid', 1024);
      if (!wat) {
        // Some API_KEY gateways authenticate the request without forwarding an agent WAT.
        if (subjectHeader) throw new WorkloadIdentityError('Missing user WAT');
        return { owner: fixedOwner, user: false };
      }
      const { payload, protectedHeader } = await jwtVerify(wat, keys, { algorithms: ['RS256'], typ: 'WAT', requiredClaims: ['exp', 'iat'] });
      if (payload.pk !== workload[1]) throw new WorkloadIdentityError('Wrong WAT account');
      if (payload.wi_arn !== arn) throw new WorkloadIdentityError('Wrong WAT workload');
      if (payload.jku !== jwks.href) throw new WorkloadIdentityError('Wrong WAT signer');
      if (protectedHeader.typ !== 'WAT' || !protectedHeader.kid || payload.ver !== 2 || payload.iat! > Date.now() / 1000 + 30 ||
          payload.iat! <= 0 || payload.exp! <= payload.iat!) throw new WorkloadIdentityError('Invalid workload identity');
      const sub = payload.end_user_sub;
      if (subjectHeader && subjectHeader !== sub) throw new WorkloadIdentityError('Conflicting user identity');
      if (Object.entries(payload).every(([k, v]) => !k.startsWith('end_user_') || v === '')) {
        return { owner: fixedOwner, user: false, wat };
      }
      if (typeof sub !== 'string' || !sub.trim() || sub.length > 1024 || typeof payload.end_user_iss !== 'string' ||
          typeof payload.end_user_aud !== 'string' || !payload.end_user_aud.trim()) throw new WorkloadIdentityError('Incomplete WAT user identity');
      const issuer = new URL(payload.end_user_iss);
      if (issuer.protocol !== 'https:' || issuer.username || issuer.password || issuer.hash) throw new WorkloadIdentityError('Invalid WAT user issuer');
      const owner = userOwner(workspace, payload.end_user_iss, sub);
      if (owner === fixedOwner) throw new WorkloadIdentityError('Conflicting owner');
      return { owner, wat, user: true };
    };
    return verify;
  }
  if (mode === 'gateway') {
    return async headers => {
      const sub = header(headers, 'x-agentcore-accessor-subjectid', 1024);
      const wat = header(headers, 'x-agentcore-accessor-wat', 16384);
      if (!wat || !sub || headers.has('x-agentcore-accessor-jwt') || headers.get('x-agentcore-workspace-id') !== workspace) {
        throw new Error('Missing trusted gateway identity');
      }
      return { owner: userOwner(workspace, 'gateway', sub), wat, user: true };
    };
  }
  if (mode !== 'jwt') throw new Error('Invalid DSH_IDENTITY_MODE');
  return userPoolIdentity(env, workspace);
}
