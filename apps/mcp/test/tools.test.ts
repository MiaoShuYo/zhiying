/**
 * #337-2 能力映射：工具注册表与 TOOLS.md 必须与真实 API 路由逐行对应，不抽样。
 *
 * Two directions are checked: every route file under apps/web/src/app/api appears in
 * TOOLS.md, and every tool points at a route file that actually exists — so neither
 * a missing tool nor an invented route can slip through.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { TOOLS, findTool, LONG_RUNNING_TOOLS, URL_NOTE } from '../src/registry.js';
import { LONG_TIMEOUT_MS } from '../src/config.js';
import { validateArgs } from '../src/validate.js';
import { callTool } from '../src/server.js';
import { createTokenGuard } from '../src/auth.js';
import { context, json, recordingFetch } from './helpers.js';

// test/ → apps/mcp/ → apps/ → 仓库根
const REPO_ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const API_ROOT = join(REPO_ROOT, 'apps', 'web', 'src', 'app', 'api');
const TOOLS_MD = join(REPO_ROOT, 'apps', 'mcp', 'TOOLS.md');
const BEGIN = '<!-- BEGIN GENERATED TABLE -->';
const END = '<!-- END GENERATED TABLE -->';

/** The generated table only — prose elsewhere also mentions tool names. */
function generatedSection(doc: string): string {
  const start = doc.indexOf(BEGIN);
  const end = doc.indexOf(END);
  assert.ok(start !== -1 && end !== -1 && end > start, 'TOOLS.md 缺少生成标记');
  return doc.slice(start, end);
}

/** Every `route.ts` under apps/web/src/app/api, as `/api/...` with `{param}` segments. */
function apiRoutes(): string[] {
  const found: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory)) {
      const full = join(directory, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (entry === 'route.ts') {
        const relative = full
          .slice(API_ROOT.length + 1)
          .replace(/\\/g, '/')
          .replace(/\/route\.ts$/, '')
          // Next 的动态段 [id] 与工具里的 {id} 是同一个路由，归一化后再比对。
          .replace(/\[([^\]]+)\]/g, '{$1}');
        found.push(`/api/${relative}`);
      }
    }
  };
  walk(API_ROOT);
  return found.sort();
}

/** The path a tool calls, taken from its `METHOD /path` route label. */
function toolPath(route: string): string {
  const afterMethod = route.slice(route.indexOf(' ') + 1);
  // Strip query strings and any explanatory suffix (`（仅生成计划，不发请求）`).
  return afterMethod.split('?')[0]!.split(' (')[0]!.split('（')[0]!;
}

test('每个工具都有页面、路由与中文描述，命名符合 zhiying_<domain>_<action>', () => {
  const seen = new Set<string>();
  for (const tool of TOOLS) {
    assert.match(tool.name, /^zhiying_[a-z0-9]+_[a-z0-9_]+$/, `工具命名不符合契约：${tool.name}`);
    assert.ok(!seen.has(tool.name), `工具名重复：${tool.name}`);
    seen.add(tool.name);

    assert.ok(tool.page?.trim(), `${tool.name} 缺少 page（TOOLS.md 需要）`);
    assert.ok(tool.route?.trim(), `${tool.name} 缺少 route`);
    assert.match(tool.route, /^(GET|POST|PUT|PATCH|DELETE) \//, `${tool.name} 的 route 必须以方法和路径开头`);
    assert.ok(tool.description?.trim(), `${tool.name} 缺少描述`);
    assert.match(tool.description, /[一-鿿]/, `${tool.name} 的描述必须是中文`);
    assert.ok(tool.description.length >= 10, `${tool.name} 的描述过短`);
  }
  assert.ok(seen.size >= 70, `工具总数偏少：${seen.size}`);
});

/**
 * Routes that exist but whose MCP tool is not written yet, with the reason.
 *
 * Deliberately empty right now: a brand-new route (e.g. #470 的 `/api/demo`) is
 * meant to turn this test red so the tool gets written — no silent exemptions.
 */
const PENDING_ROUTES: Record<string, string> = {
  // #341（Chief 12-24 裁决①）：GET param/models 为只读元数据端点，刻意不工具化——
  // 契约维持 recommend/validate 两工具（read 档），本登记为永久豁免而非在途待补。
  '/api/projects/{id}/param/models': '#341 裁决：刻意不工具化，维持契约两工具',
};

/**
 * 反向登记：工具已写好、端点尚未落盘（契约已批准，后端在做）。
 * 与 PENDING_ROUTES 相反——这里豁免的是「工具指向的路由还不存在」。
 * 落盘后必须删掉登记项，让测试恢复为硬校验。
 *
 * 当前为空：#370 的 `POST /api/plan/dryrun` 已落盘（Johnson 引擎完成），
 * zhiying_dryrun_plan 恢复硬校验。
 */
const PENDING_TOOL_ROUTES: Record<string, string> = {};

test('TOOLS.md 覆盖每一个真实 API 路由（逐行对应，不抽样）', () => {
  assert.ok(existsSync(TOOLS_MD), '缺少 apps/mcp/TOOLS.md');
  const doc = readFileSync(TOOLS_MD, 'utf8');
  const routes = apiRoutes();
  assert.ok(routes.length >= 50, `路由数偏少：${routes.length}`);

  const missing = routes.filter(route => !doc.includes(route) && !PENDING_ROUTES[route]);
  assert.deepEqual(missing, [], `TOOLS.md 未覆盖的路由：\n${missing.join('\n')}`);

  const pending = routes.filter(route => PENDING_ROUTES[route]);
  if (pending.length) {
    console.log(`    ⚠️ 在途路由（已登记，待对应 issue 定稿后补工具）：${pending.map(route => `${route} — ${PENDING_ROUTES[route]}`).join('；')}`);
  }
});

test('TOOLS.md 覆盖每一个工具名', () => {
  const doc = readFileSync(TOOLS_MD, 'utf8');
  const missing = TOOLS.filter(tool => !doc.includes(tool.name)).map(tool => tool.name);
  assert.deepEqual(missing, [], `TOOLS.md 未列出的工具：\n${missing.join('\n')}`);
});
test('每个工具调用的路由都真实存在（不发明端点）', () => {
  const routes = new Set(apiRoutes());
  const missing: string[] = [];
  const awaiting: string[] = [];
  for (const tool of TOOLS) {
    const path = toolPath(tool.route);
    if (routes.has(path)) continue;
    const reason = PENDING_TOOL_ROUTES[tool.name];
    if (reason) awaiting.push(`${tool.name} → ${path}（${reason}）`);
    else missing.push(`${tool.name} → ${path}`);
  }
  assert.deepEqual(missing, [], `工具指向了不存在的路由：\n${missing.join('\n')}`);
  // 反向的在途登记：工具先写、端点后落。打印而不是静默放过，落盘后须移除登记。
  if (awaiting.length) {
    console.log(`    ⚠️ 在途端点（工具已就位，等后端落盘，落盘后请移除登记）：\n      ${awaiting.join('\n      ')}`);
  }
});

test('#370 execute 回传剥离预览附加字段：verified 不进计划契约，其余原样', async () => {
  const tool = TOOLS.find(item => item.name === 'zhiying_dryrun_execute');
  assert.ok(tool, 'execute 工具必须注册');
  assert.ok(tool!.build, 'execute 工具必须有 build');
  const plan = { planContractVersion: '1', fingerprint: 'sha256:x', workflow: { kind: 'auto-video' }, inputs: {}, expiresAt: '2099-01-01T00:00:00Z', verified: true };
  const request = await tool!.build!({ plan } as never);
  const sent = (request as { json: { plan: Record<string, unknown> } }).json.plan;
  assert.ok(!('verified' in sent), 'verified 必须被剥离（服务端 TOP_KEYS 精确校验会 400）');
  assert.equal(sent.fingerprint, 'sha256:x', '其余计划字段原样回传');
  assert.equal(sent.planContractVersion, '1');
});

test('TOOLS.md 标注了每个敏感工具与 #339/#340/#346 新端点', () => {
  const doc = readFileSync(TOOLS_MD, 'utf8');
  const table = generatedSection(doc);
  const sensitive = TOOLS.filter(tool => Boolean(tool.sensitive));
  assert.ok(sensitive.length >= 8, `敏感工具数量偏少：${sensitive.length}`);
  for (const tool of sensitive) {
    const line = table.split('\n').find(row => row.includes(`\`${tool.name}\``));
    assert.ok(line, `TOOLS.md 映射表缺少敏感工具 ${tool.name}`);
    assert.match(line!, /\*\*(是|条件)\*\*/, `${tool.name} 在映射表中未标注为敏感`);
  }

  // 新端点必须在表里能查到。
  for (const marker of ['/api/jobs/{id}/pause', '/api/jobs/{id}/resume', '/api/health', '/api/projects/{id}/chapters/{index}/retry']) {
    assert.ok(doc.includes(marker), `TOOLS.md 缺少新端点 ${marker}`);
  }
});

test('findTool 能按名取到工具，未知名返回 undefined', () => {
  assert.equal(findTool('zhiying_project_list')?.route, 'GET /api/projects');
  assert.equal(findTool('zhiying_nope_nope'), undefined);
  assert.ok(TOOLS.every(tool => findTool(tool.name) === tool));
});

test('长耗时工具拿到 600s 默认超时，短工具保持 30s', () => {
  // 契约下限 600s；这些工具的上游是同步等待的本地推理/IO，30s 必失败并留下半成品任务。
  assert.ok(LONG_TIMEOUT_MS >= 600_000, `LONG_TIMEOUT_MS=${LONG_TIMEOUT_MS} 低于 600s`);
  for (const name of LONG_RUNNING_TOOLS) {
    const tool = findTool(name);
    assert.ok(tool, `LONG_RUNNING_TOOLS 里有未知工具 ${name}`);
    assert.equal(tool.timeoutMs, LONG_TIMEOUT_MS, `${name} 应使用长超时默认值`);
    assert.ok(tool.timeoutMs! >= 600_000, `${name} 超时低于 600s`);
  }

  // 关键回归：QA 实测 voice_generate 上游 >100s，绝不能回到 30s。
  assert.equal(findTool('zhiying_voice_generate')?.timeoutMs, LONG_TIMEOUT_MS);
  assert.equal(findTool('zhiying_scene_regenerate')?.timeoutMs, LONG_TIMEOUT_MS);
  assert.equal(findTool('zhiying_render_start')?.timeoutMs, LONG_TIMEOUT_MS);

  // 短工具不设长超时（走服务端默认 30s，服务挂死时快速失败）。
  for (const name of ['zhiying_project_get', 'zhiying_task_list', 'zhiying_project_create', 'zhiying_chapter_retry', 'zhiying_job_pause']) {
    assert.equal(findTool(name)?.timeoutMs, undefined, `${name} 不该是长耗时工具`);
  }
});

test('每个工具都暴露可选的 timeoutMs 入参，且 schema 与校验一致', () => {
  for (const tool of TOOLS) {
    const properties = ((tool.inputSchema as Record<string, unknown>).properties ?? {}) as Record<string, unknown>;
    assert.ok('timeoutMs' in properties, `${tool.name} 缺少 timeoutMs 入参`);
    const property = properties.timeoutMs as { type: string; minimum: number; maximum: number };
    assert.equal(property.type, 'integer');
    assert.equal(property.minimum, 1_000);
    assert.equal(property.maximum, 2 * 60 * 60 * 1000);
    // 必须可选：设为必填会让所有现有调用失败。
    const required = ((tool.inputSchema as Record<string, unknown>).required as string[] | undefined) ?? [];
    assert.ok(!required.includes('timeoutMs'), `${tool.name} 不应把 timeoutMs 设为必填`);
    // 关键：additionalProperties:false 时，带上 timeoutMs 不得被当成未知参数拒绝。
    // （只传 timeoutMs 可能缺该工具的必填项，所以只检查 timeoutMs 自身有没有被判非法。）
    const probe = validateArgs(tool.inputSchema, { timeoutMs: 600_000 });
    assert.ok(
      !probe.errors.some(item => item.includes('timeoutMs')),
      `${tool.name} 应接受 timeoutMs，实际报错：${probe.errors.join(' | ')}`,
    );
  }
});

// ---------------------------------------------------------------------------
// #337-A 二进制硬规则：返回 URL，永不内联资源体
// ---------------------------------------------------------------------------

test('zhiying_output_url 构造 URL 并且一次请求都不发', async () => {
  const guard = createTokenGuard('test-token');
  // 任何请求都直接失败——这个工具必须零网络调用。
  const recorder = recordingFetch(() => { throw new Error('output_url 不应发起任何 HTTP 请求'); });
  const ctx = context(recorder);

  const result = await callTool(ctx, guard, 'test-token', 'zhiying_output_url', { id: 'p1', jobId: 'j9' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.ok);
  const data = result.data as { url: string; note: string };
  assert.equal(data.url, 'http://127.0.0.1:3000/api/projects/p1/output?jobId=j9');
  assert.match(data.note, /MCP 不传输二进制/);
  assert.match(data.note, /ZHIYING_API_BASE/);
  assert.equal(recorder.calls.length, 0, '不得发起任何请求，更不能读取资源体');

  // 省略 jobId / 带 inline 时同样只拼地址。
  const latest = await callTool(ctx, guard, 'test-token', 'zhiying_output_url', { id: 'p1' });
  assert.ok(latest.ok && (latest.data as { url: string }).url === 'http://127.0.0.1:3000/api/projects/p1/output');
  const inline = await callTool(ctx, guard, 'test-token', 'zhiying_output_url', { id: 'p1', inline: true });
  assert.ok(inline.ok && (inline.data as { url: string }).url.includes('inline=1'));
});

test('zhiying_visual_qa_report：带 file 返回 URL，不带 file 仍读 JSON 报告', async () => {
  const guard = createTokenGuard('test-token');
  const recorder = recordingFetch(() => json({ jobId: 'j1', report: { findings: [] } }));
  const ctx = context(recorder);

  // 不带 file：正常请求 JSON 报告。
  const report = await callTool(ctx, guard, 'test-token', 'zhiying_visual_qa_report', { id: 'p1' });
  assert.equal(report.ok, true);
  assert.equal(recorder.calls.length, 1, 'JSON 报告应正常请求一次');

  // 带 file（PNG/HTML）：返回 URL，不再请求。
  const before = recorder.calls.length;
  const file = await callTool(ctx, guard, 'test-token', 'zhiying_visual_qa_report', { id: 'p1', file: 'preflight/frame-000001.png' });
  assert.equal(file.ok, true);
  assert.ok(file.ok);
  const data = file.data as { url: string; note: string };
  assert.match(data.url, /\/api\/projects\/p1\/visual-qa\?file=preflight%2Fframe-000001\.png/);
  assert.match(data.note, /不传输二进制/);
  assert.equal(recorder.calls.length, before, '带 file 时不得发起请求');
});

test('二进制工具清单被显式登记，避免新增端点时漏改', () => {
  const returnsUrl = TOOLS.filter(tool => tool.returnsUrl !== undefined).map(tool => tool.name).sort();
  assert.deepEqual(returnsUrl, [
    'zhiying_backup_download_url',
    'zhiying_output_url',
    'zhiying_subtitles_export',
    'zhiying_visual_qa_report',
  ]);
  const attachUrl = TOOLS.filter(tool => tool.attachUrl !== undefined).map(tool => tool.name).sort();
  assert.deepEqual(attachUrl, ['zhiying_delivery_get'], '交付包路由带 probe 才是 JSON，必须登记为 attachUrl');
  assert.equal(URL_NOTE.includes('MCP 不传输二进制'), true);

  // TOOLS.md 路由列必须标注，客户端一眼能看出哪些只返回地址。
  const doc = readFileSync(TOOLS_MD, 'utf8');
  const table = generatedSection(doc);
  for (const name of returnsUrl) {
    const line = table.split('\n').find(row => row.includes(`\`${name}\``));
    assert.ok(line, `映射表缺少 ${name}`);
    assert.match(line!, /URL，不拉流/, `${name} 的路由列缺少「URL，不拉流」标注`);
  }
});

test('urlOnly 工具零 fetch，URL 拼接保留全部参数', async () => {
  const guard = createTokenGuard('test-token');
  const recorder = recordingFetch(() => { throw new Error('urlOnly 工具不应发起任何 HTTP 请求'); });
  const ctx = context(recorder);

  const cases: [string, Record<string, unknown>, string][] = [
    ['zhiying_output_url', { id: 'p1', jobId: 'j9' }, 'http://127.0.0.1:3000/api/projects/p1/output?jobId=j9'],
    ['zhiying_output_url', { id: 'p1', inline: true }, 'http://127.0.0.1:3000/api/projects/p1/output?inline=1'],
    ['zhiying_subtitles_export', { id: 'p1', format: 'vtt' }, 'http://127.0.0.1:3000/api/projects/p1/subtitles?format=vtt'],
    ['zhiying_subtitles_export', { id: 'p1' }, 'http://127.0.0.1:3000/api/projects/p1/subtitles?format=srt'],
    ['zhiying_backup_download_url', { id: 'p1', snapshotId: 'snap-1' }, 'http://127.0.0.1:3000/api/projects/p1/backups?download=snap-1'],
  ];

  for (const [name, args, expected] of cases) {
    const result = await callTool(ctx, guard, 'test-token', name, args);
    assert.equal(result.ok, true, `${name}: ${JSON.stringify(result)}`);
    assert.ok(result.ok);
    const data = result.data as { url: string; note: string };
    assert.equal(data.url, expected, `${name} 的 URL 拼接不正确`);
    assert.match(data.note, /不传输二进制/);
  }

  assert.equal(recorder.calls.length, 0, 'urlOnly 工具全程零请求');
});

test('zhiying_delivery_get 走 probe 分支拿 JSON，并附上不含 probe 的下载地址', async () => {
  const guard = createTokenGuard('test-token');
  const recorder = recordingFetch(call => {
    // 只有 probe=1 才是 JSON；不带 probe 会流式返回 ZIP，必须断言请求永远带 probe。
    const probe = new URL(call.url).searchParams.get('probe');
    if (probe !== '1') throw new Error(`交付包路由未走探测分支（probe=${probe}），会把 ZIP 拉进 MCP`);
    return json({ ok: true, name: '交付包.zip', bytes: 1024, file: 'a.zip' });
  });
  const ctx = context(recorder);

  const result = await callTool(ctx, guard, 'test-token', 'zhiying_delivery_get', { id: 'p1', jobId: 'j1' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.ok);
  const data = result.data as Record<string, unknown>;
  assert.equal(data.name, '交付包.zip', 'JSON 元数据必须保留');
  assert.equal(data.bytes, 1024);
  // 下载地址不能带 probe=1，否则拿到 JSON 而不是 ZIP。
  assert.equal(data.url, 'http://127.0.0.1:3000/api/projects/p1/delivery/j1');
  assert.match(String(data.note), /不传输二进制/);
  assert.equal(recorder.calls.length, 1);
  assert.match(recorder.calls[0]!.url, /probe=1/, '请求必须走探测分支');
});

test('交付包探测失败时错误语义不被 URL 模式吞掉', async () => {
  const guard = createTokenGuard('test-token');
  const recorder = recordingFetch(() => json({ error: '这个交付包是在质检出现阻断问题之前生成的，已过期', stale: 'qc-blocking' }, 409));
  const ctx = context(recorder);

  const result = await callTool(ctx, guard, 'test-token', 'zhiying_delivery_get', { id: 'p1', jobId: 'j1' });
  assert.equal(result.ok, false, '409 必须仍是失败，不能因为附带 url 就报成功');
  assert.ok(!result.ok);
  assert.equal(result.error.details?.status, 409);
  assert.match(result.error.message, /已过期/);
});
