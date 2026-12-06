/**
 * MCP server wiring (#337).
 *
 * Uses the SDK's low-level `Server` rather than `McpServer` on purpose: the
 * registry already carries plain JSON Schema, and the higher-level helper would
 * require zod — which this package is not allowed to depend on.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { ApiClient, type FetchLike } from './api.js';
import { createTokenGuard, TOKEN_INVALID_MESSAGE } from './auth.js';
import { CONFIRM_ARGUMENT, confirmationRejected, confirmationRequired, requiresConfirm } from './confirm.js';
import { ConfirmationGate } from './confirmation.js';
import { AutoDriver } from './auto.js';
import { CAPABILITY_LABELS, capabilityOf, minimumTierFor, tierAllows, type Capability } from './permissions.js';
import { tokenRegistry, type TokenGrant, type TokenRegistry } from './token-registry.js';
import { redactToken, resolveTimeoutMs, type McpConfig } from './config.js';
import { TIMEOUT_ARGUMENT, TOOLS, URL_NOTE, CONTRACT_VERSION, type ToolContext, type ToolDef } from './registry.js';
import { ERROR_CODES, fail, ok, toFailure, type ToolResult } from './result.js';
import { validateArgs } from './validate.js';

export const SERVER_NAME = 'zhiying-mcp';
export const SERVER_VERSION = '1.9.3';

/** Stdio messages are JSON-RPC; large base64 uploads need more than the 10MB default. */
export const MAX_STDIO_BUFFER = 64 * 1024 * 1024;

export type CreateServerOptions = {
  config: McpConfig;
  /** Injected in tests; defaults to global fetch. */
  fetchImpl?: FetchLike;
};

export function createServer(options: CreateServerOptions): Server {
  const { config, fetchImpl } = options;
  // The confirmation HMAC key is the MCP access token: clients hold that value but
  // cannot produce a valid signature for a token they mint themselves.
  const context: ToolContext = {
    api: new ApiClient(config.apiBase, config.timeoutMs, config.token, fetchImpl),
    confirmation: new ConfirmationGate(config.token),
    tokens: tokenRegistry,
  };
  // #338: keeps one-shot runs moving between client calls; `.unref()`ed so it can
  // never hold the process open.
  context.auto = new AutoDriver(context);
  context.auto.start();
  const tokenGuard = createTokenGuard(config.token);

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        '知影本地 AI 知识视频工作室的 MCP 工具集。所有工具都会调用本机 Web 服务的现有 REST API，行为与页面操作完全一致。' +
        '破坏性操作（删除项目/备份/素材、恢复备份、从头重跑、清空分镜等）需两步确认：先调用一次，服务端返回 confirmationToken 与影响面预览，' +
        '再把该令牌原样作为 confirm 参数、参数完全一致地重调一次才会执行（令牌绑定参数、有效期 10 分钟、一次性）。传 confirm: true 不会放行。' +
        '详见 apps/mcp/TOOLS.md。',
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
    // #455: clients pin the contract version they were built against; see CHANGELOG.md.
    contractVersion: CONTRACT_VERSION,
  }));

  server.setRequestHandler(CallToolRequestSchema, async request => {
    const result = await callTool(context, tokenGuard, process.env.ZHIYING_MCP_TOKEN?.trim() ?? '', request.params.name, asArgs(request.params.arguments));
    // `isError` marks a tool-level failure for the protocol; the structured payload
    // still travels as text so clients get the { ok, error } shape the contract requires.
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: !result.ok };
  });

  return server;
}

type UnknownArgs = Record<string, unknown>;

function asArgs(value: unknown): UnknownArgs {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as UnknownArgs) : {};
}

type Access = { ok: true; grant: TokenGrant } | { ok: false; result: ToolResult<unknown> };

/**
 * Resolve the caller's rights from the server-side registry and check this call
 * against them: tier first (cheap), then resource scope.
 *
 * Nothing the client sent influences the outcome — the registry decides. Denials
 * name the tier held and the minimum tier required, so an operator can act on it
 * without leaking anything about other tokens.
 */
function authorize(context: ToolContext, token: string, tool: ToolDef, args: UnknownArgs): Access {
  const registry: TokenRegistry = context.tokens ?? tokenRegistry;
  const verified = registry.verify(token);
  if (!verified.ok) {
    return { ok: false, result: fail(ERROR_CODES.unauthorized, verified.message, { reason: verified.reason }) };
  }

  const grant = verified.grant;
  const capability: Capability = capabilityOf(tool);
  if (!tierAllows(grant.tier, capability)) {
    return {
      ok: false,
      result: fail(
        ERROR_CODES.forbidden,
        `访问令牌权限档位为 ${grant.tier}，无权执行${CAPABILITY_LABELS[capability]}类工具「${tool.name}」；该操作至少需要 ${minimumTierFor(capability)} 档`,
        { tier: grant.tier, requiredTier: minimumTierFor(capability), capability, tool: tool.name },
      ),
    };
  }

  if (grant.projects) {
    const scope = resourceScopeOf(tool, args);
    if (scope && !grant.projects.includes(scope)) {
      return {
        ok: false,
        result: fail(
          ERROR_CODES.forbidden,
          `跨资源越权：该令牌只能访问项目 ${grant.projects.join('、')}，不能访问 ${scope}`,
          { tier: grant.tier, scope, allowedProjects: grant.projects, tool: tool.name },
        ),
      };
    }
  }

  return { ok: true, grant };
}

/** The project a call touches, when the route is project-scoped; null otherwise. */
function resourceScopeOf(tool: ToolDef, args: UnknownArgs): string | null {
  if (!tool.route.includes('projects/{id}')) return null;
  for (const key of ['id', 'projectId']) {
    const value = args[key];
    if (typeof value === 'string' && value) return value;
  }
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Run one tool call end to end: token → schema → semantic checks → confirmation
 * gate → build → HTTP. Every failure becomes a `{ ok: false, error }` payload with
 * a Chinese message; the token and any stack trace are stripped before it leaves.
 *
 * `token` is the token observed for this call (the environment as it stands now);
 * the guard compares it in constant time against the one captured at startup.
 */
export async function callTool(
  context: ToolContext,
  tokenGuard: (candidate: string) => boolean,
  token: string,
  name: string,
  args: UnknownArgs,
): Promise<ToolResult<unknown>> {
  if (!tokenGuard(token)) return fail(ERROR_CODES.unauthorized, TOKEN_INVALID_MESSAGE);

  const tool = TOOLS.find(entry => entry.name === name);
  if (!tool) return fail(ERROR_CODES.invalidArguments, `未知工具：${name}。请用 tools/list 获取可用工具列表`, { tool: name });

  // #455: rights come from the server-side registry, never from anything the client says.
  const access = authorize(context, token, tool, args);
  if (!access.ok) return access.result;

  const schema = validateArgs(tool.inputSchema, args);
  if (!schema.valid) {
    return fail(ERROR_CODES.invalidArguments, `参数校验失败：${schema.errors.join('；')}`, { errors: schema.errors });
  }

  if (tool.validate) {
    const message = tool.validate(args);
    if (message) return fail(ERROR_CODES.invalidArguments, message);
  }

  if ((await requiresConfirm(tool.sensitive, args, context))) {
    const gate = context.confirmation;
    const candidate = args[CONFIRM_ARGUMENT];
    const clientId = access.grant.clientId;
    // Any refusal re-issues a fresh token so the legitimate flow can continue;
    // the credential itself stays bound to these exact arguments and this client.
    const fresh = () => gate.issue(tool.name, args, clientId);

    if (typeof candidate !== 'string' || !candidate) {
      return confirmationRequired(tool.name, await safePreview(tool, args, context), fresh());
    }
    const verdict = gate.verify(candidate, tool.name, args, clientId);
    if (!verdict.ok) {
      return confirmationRejected(tool.name, await safePreview(tool, args, context), verdict.reason, verdict.message, fresh());
    }
  }

  // Composite tools (#338 orchestration) own their own request sequence; everything
  // else is the single build+request path below.
  if (tool.execute) {
    try {
      return await tool.execute(args, context);
    } catch (error) {
      const failure = toFailure(error, ERROR_CODES.internalError, `执行 ${tool.name} 时发生内部错误`);
      return fail(failure.error.code, redactToken(failure.error.message, token), failure.error.details);
    }
  }

  // Every tool must provide exactly one execution path; this guards registry edits.
  if (!tool.build) return fail(ERROR_CODES.internalError, `${tool.name} 未定义 execute 或 build，无法执行`);

  // Binary endpoints never stream through MCP: hand back a URL instead (#337-A).
  const asUrl = typeof tool.returnsUrl === 'function' ? tool.returnsUrl(args) : tool.returnsUrl === true;
  if (asUrl) {
    try {
      const plan = await tool.build(args);
      return ok({ url: context.api.url(plan.path, plan.query), note: URL_NOTE });
    } catch (error) {
      const failure = toFailure(error, ERROR_CODES.internalError, `生成 ${tool.name} 的下载地址时发生内部错误`);
      return fail(failure.error.code, redactToken(failure.error.message, token), failure.error.details);
    }
  }

  try {
    const plan = await tool.build(args);
    const response = await context.api.request(plan.method, plan.path, {
      query: plan.query,
      json: plan.json,
      form: plan.form,
      headers: plan.headers,
      // Long synchronous tools get 600s by default; a client `timeoutMs` wins, clamped.
      timeoutMs: resolveTimeoutMs(args[TIMEOUT_ARGUMENT], tool.timeoutMs),
    });
    if (!response.ok) return response;
    // Routes with a JSON probe keep their 404/409 semantics; the bytes stay on the URL.
    if (tool.attachUrl && isPlainObject(response.data)) {
      const strip = tool.attachUrl.strip ?? [];
      const downloadQuery = Object.fromEntries(Object.entries(plan.query ?? {}).filter(([key]) => !strip.includes(key)));
      return ok({ ...(response.data as Record<string, unknown>), url: context.api.url(plan.path, downloadQuery), note: URL_NOTE });
    }
    return ok(response.data);
  } catch (error) {
    const failure = toFailure(error, ERROR_CODES.internalError, `执行 ${tool.name} 时发生内部错误`);
    return fail(failure.error.code, redactToken(failure.error.message, token), failure.error.details);
  }
}

/** A failing impact preview must never block the refusal — a generic preview still refuses. */
async function safePreview(tool: ToolDef, args: UnknownArgs, context: ToolContext) {
  try {
    const impact = tool.preview ? await tool.preview(args, context) : null;
    return impact ?? { summary: '该操作会永久删除数据', affected: [] };
  } catch {
    return { summary: '无法读取当前状态，执行后将永久删除数据', affected: [`项目 ${String(args.id ?? args.path ?? '')}`] };
  }
}

/** Connect a server to stdio. Exported so tests and the entry point share one path. */
export async function connectStdio(server: Server): Promise<void> {
  await server.connect(new StdioServerTransport(undefined, undefined, { maxBufferSize: MAX_STDIO_BUFFER }));
}
