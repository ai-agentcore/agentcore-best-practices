import { exportJWK, generateKeyPair, SignJWT } from 'jose';

export async function localUserPool(t, workspace) {
  const config = { DSH_IDENTITY_MODE: 'jwt', AGENTCORE_WORKSPACE_ID: workspace, DSH_JWT_ISSUER: 'https://pool.test',
    DSH_JWT_AUDIENCE: 'dsh-test', DSH_JWT_JWKS_URI: 'https://pool.test/keys' };
  const pair = await generateKeyPair('RS256');
  const jwk = { ...await exportJWK(pair.publicKey), kid: 'current', alg: 'RS256' };
  const account = '100000000';
  const jwks = 'https://signer.test/' + account + '/.well-known/wat-keys.json';
  const arn = 'acs:agentidentity:cn-hangzhou:' + account + ':workloadidentitydirectory/default/workloadidentity/' + workspace + '-agent-demo-latest';
  const watConfig = { DSH_IDENTITY_MODE: 'wat', AGENTCORE_WORKSPACE_ID: workspace, DSH_OWNER_ID: 'fixed-owner',
    DSH_WAT_WORKLOAD_ARN: arn, DSH_WAT_JWKS_URI: jwks };
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => [config.DSH_JWT_JWKS_URI, jwks].includes(url)
    ? Promise.resolve(Response.json({ keys: [jwk] })) : originalFetch(url, options));
  const now = Math.floor(Date.now() / 1000);
  const token = (changes = {}, secret = pair.privateKey) => new SignJWT({ sub: 'u1', aud: config.DSH_JWT_AUDIENCE,
    iss: config.DSH_JWT_ISSUER, iat: now, exp: now + 300, jti: 'j1', login_sid: 'login1', scope: 'openid profile', ...changes })
    .setProtectedHeader({ alg: 'RS256', kid: 'current' }).sign(secret);
  const wat = (sub, changes = {}, secret = pair.privateKey) => new SignJWT({ pk: account, jku: jwks, wi_arn: arn, ver: 2,
    iat: now, exp: now + 300, ...(sub ? { end_user_sub: sub, end_user_iss: config.DSH_JWT_ISSUER,
      end_user_aud: config.DSH_JWT_AUDIENCE } : {}), ...changes }).setProtectedHeader({ alg: 'RS256', typ: 'WAT', kid: 'current' }).sign(secret);
  return { config, now, token, watConfig, wat };
}
