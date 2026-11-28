import { createRequire } from 'node:module';
import { ResourceSTSProvider, HIGH_CODE_SDK_PURPOSE } from 'alibabacloud-agentcore-sdk/auth';
import { createRuntimeSource } from 'alibabacloud-agentcore-sdk/runtime';

const require = createRequire(import.meta.url);
const { default: IdentityClient, GetWorkloadAccessTokenForJWTRequest } =
  require('@alicloud/agentidentitydata20251127') as typeof import('@alicloud/agentidentitydata20251127');
const { $OpenApiUtil } = require('@alicloud/openapi-core') as typeof import('@alicloud/openapi-core');

export async function exchangeUserToken(userToken: string, workloadIdentityName: string, endpoint: string) {
  const source = createRuntimeSource();
  let sts: ResourceSTSProvider | undefined;
  try {
    const runtime = await source.resolve();
    if (!runtime.controllerEndpoint || !runtime.agentSATokens ||
        endpoint !== 'agentidentitydata.' + runtime.config.regionId + '.aliyuncs.com') throw new Error('Invalid MCP identity endpoint');
    sts = new ResourceSTSProvider(runtime.controllerEndpoint, runtime.agentSATokens, { timeoutMs: 4000 });
    const c = await sts.get(HIGH_CODE_SDK_PURPOSE);
    const identity = new IdentityClient(new $OpenApiUtil.Config({ endpoint, type: 'sts', accessKeyId: c.accessKeyId,
      accessKeySecret: c.accessKeySecret, securityToken: c.securityToken, connectTimeout: 3000, readTimeout: 4000 }));
    const response = await identity.getWorkloadAccessTokenForJWT(new GetWorkloadAccessTokenForJWTRequest({ workloadIdentityName, userToken }));
    const token = response.body?.workloadAccessToken;
    if (!token) throw new Error('Missing delegated workload token');
    return token;
  } finally { sts?.close(); await source.close(); }
}
