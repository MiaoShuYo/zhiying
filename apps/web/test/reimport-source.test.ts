/**
 * V1.9.4 #474 资料重新导入（前端）：表单校验/URL 判定/影响面文案的纯函数，
 * 以及入口、字段与防重复提交的源码契约断言（node:test 无浏览器，组件交互由 QA 实机跑）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describeReimportImpact, isUrlLike, pollReplaceOutcome, reimportValidation, replaceErrorMessage, type ReimportPreview } from '../src/components/reimport-modal';

const read = (relative: string) => readFileSync(resolve(process.cwd(), 'apps/web/src', relative), 'utf8');

test('#474 URL 判定与新建项目一致：http(s) 开头视为网页，其余视为粘贴文本', () => {
  assert.equal(isUrlLike('https://example.com/article'), true);
  assert.equal(isUrlLike('HTTP://example.com'), true, '大小写不敏感');
  assert.equal(isUrlLike('  https://example.com  '), true, '容忍首尾空白');
  assert.equal(isUrlLike('见 https://example.com 的说明'), false, '正文里混 URL 不算网页来源');
  assert.equal(isUrlLike(''), false);
  assert.equal(isUrlLike('这是一段直接粘贴的讲解文本'), false);
});

test('#474 提交前校验：文件、链接、粘贴文本三选一即可，空输入拒绝', () => {
  const fakeFile = { name: 'a.pdf' } as File;
  assert.equal(reimportValidation({ file: fakeFile, text: '' }), null, '选了文件即可');
  assert.equal(reimportValidation({ file: null, text: 'https://example.com/a' }), null, '网页链接即可');
  assert.equal(reimportValidation({ file: null, text: '粘贴的讲解素材内容' }), null, '粘贴文本即可');
  assert.equal(reimportValidation({ file: null, text: '   ' }), '请选择本地文件、填写网页链接，或粘贴文本');
  assert.equal(reimportValidation({ file: null, text: '' }), '请选择本地文件、填写网页链接，或粘贴文本');
});

test('#474 影响面文案：三类产物分别提示，无产物不虚增恐吓，空值安全', () => {
  assert.deepEqual(describeReimportImpact(null), []);
  assert.deepEqual(describeReimportImpact({}), []);
  assert.deepEqual(describeReimportImpact({ storyboardScenes: 0, audioScenes: 0, exports: 0 }), [], '全 0 不产出空洞提示');

  const lines = describeReimportImpact({ storyboardScenes: 12, audioScenes: 8, exports: 3 });
  assert.equal(lines.length, 3);
  assert.match(lines[0], /12 个分镜场景/, '分镜影响面');
  assert.match(lines[0], /重新生成分镜前请勿据此导出/, '保留旧分镜时要警示不可当作新产物');
  assert.match(lines[1], /8 个场景生成过语音/);
  assert.match(lines[2], /3 份导出记录/);
  assert.match(lines[2], /不会被删除或静默覆盖/, '历史成片不得静默删除是硬要求');

  const partial = describeReimportImpact({ storyboardScenes: 2 });
  assert.equal(partial.length, 1, '只有分镜时只提示分镜');
  assert.match(partial[0], /2 个分镜场景/);
});

test('#474 定稿契约：GET 字段名、乐观锁、stale_source 指引、默认保留旧分镜', () => {
  const modal = read('components/reimport-modal.tsx');

  // GET 定稿为扁平结构：currentKind/filename/importMode/updatedAt + impact.audioScenes/exports + canReplace/blockedReason。
  assert.match(modal, /currentKind/, '扁平 currentKind');
  assert.match(modal, /impact\.audioScenes/, '影响面字段用定稿名 audioScenes');
  assert.match(modal, /impact\.exports/, '影响面字段用定稿名 exports');
  assert.ok(!/sceneAudios/.test(modal), '上一版字段名 sceneAudios 不得残留');
  assert.ok(!/exportedVideos/.test(modal), '上一版字段名 exportedVideos 不得残留');
  assert.match(modal, /preview\?\.canReplace === false/, '按定稿 canReplace 判定禁用');
  assert.match(modal, /preview\?\.blockedReason/, '锁定原因用定稿字段 blockedReason');

  // 乐观锁：打开弹窗时的 updatedAt 必须回传；409 stale_source 给可操作指引。
  assert.match(modal, /form\.set\('expectedUpdatedAt', preview\.updatedAt\)/, 'expectedUpdatedAt 必须回传');
  // 必传语义：GET 拿不到 updatedAt 就禁用下一步，从不发出缺乐观锁的 POST。
  assert.match(modal, /const missingLock = !preview\?\.updatedAt/, '缺 updatedAt 判定');
  assert.match(modal, /disabled=\{Boolean\(validation\) \|\| blocked \|\| previewLoading \|\| missingLock\}/, '下一步被必传闸禁用');
  assert.equal(
    replaceErrorMessage(409, { error: '资料已被修改', code: 'stale_source' }),
    '资料已被修改；资料已在其他窗口更新，请关闭弹窗刷新后重试',
    'stale_source 要给可操作指引',
  );
  assert.equal(replaceErrorMessage(409, { error: '项目正在执行（storyboarding · running）', code: 'project_busy' }), '项目正在执行（storyboarding · running）', '其余 409 原样透传');

  // A 方案（Bruce 最终版）：默认保留旧分镜（不发 invalidateStoryboard），勾选才发 true；未勾选必须警示。
  assert.match(modal, /useState\(false\)[\s\S]{0,120}clearStoryboard|clearStoryboard, setClearStoryboard\] = useState\(false\)/, '默认保留（false）');
  assert.match(modal, /form\.set\('invalidateStoryboard', 'true'\)/, '勾选时才发 invalidateStoryboard=true');
  assert.match(modal, /不要把旧分镜当作新资料的有效产物/, '保留旧分镜时必须警示');

  // 异步结果走 GET /source 的 replace:{inProgress,error} 轮询。
  assert.match(modal, /pollReplaceOutcome/, '必须实现结果轮询');
  assert.match(modal, /inProgress/, '轮询判定用定稿字段 inProgress');
  const previewShape = {} as ReimportPreview;
  assert.equal(previewShape.canReplace, undefined, '类型可缺省（GET 失败退化为固定说明）');
});

test('#474 异步结果轮询：inProgress 继续等，回滚后返回失败原因，无字段按成功，网络抖动不误判', async () => {
  const calls: string[] = [];
  const sequence: (string | 'network-error')[] = ['in-progress', 'in-progress', 'failed'];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    const step = sequence[Math.min(calls.length - 1, sequence.length - 1)]!;
    if (step === 'network-error') throw new Error('fetch failed');
    if (step === 'in-progress') return new Response(JSON.stringify({ replace: { inProgress: true, error: null } }), { status: 200 });
    return new Response(JSON.stringify({ replace: { inProgress: false, error: 'PDF 解析失败：文件损坏' } }), { status: 200 });
  }) as typeof fetch;
  const failure = await pollReplaceOutcome('p1', { fetchImpl, intervalMs: 1 });
  assert.equal(failure, 'PDF 解析失败：文件损坏', '失败原因原样返回');
  assert.ok(calls.length >= 3, 'inProgress 期间持续轮询');

  // 无 replace 字段（成功后清除或后端未返回）按成功处理。
  const noField = await pollReplaceOutcome('p1', { fetchImpl: (async () => new Response(JSON.stringify({ sourceText: '新正文' }), { status: 200 })) as typeof fetch, intervalMs: 1 });
  assert.equal(noField, null);

  // 网络抖动不误判失败：一次失败后下一次成功。
  let attempt = 0;
  const flaky = (async () => {
    attempt += 1;
    if (attempt === 1) throw new Error('fetch failed');
    return new Response(JSON.stringify({ replace: { inProgress: false, error: null } }), { status: 200 });
  }) as typeof fetch;
  assert.equal(await pollReplaceOutcome('p1', { fetchImpl: flaky, intervalMs: 1 }), null);

  // 超时给可操作提示而不是静默。
  const stuck = await pollReplaceOutcome('p1', { fetchImpl: (async () => new Response(JSON.stringify({ replace: { inProgress: true } }), { status: 200 })) as typeof fetch, attempts: 2, intervalMs: 1 });
  assert.match(String(stuck), /超时/, '轮询超时要提示刷新确认');
});

test('#474 源码契约：三态入口、字段与新建一致、防重复提交、确认文案', () => {
  const modal = read('components/reimport-modal.tsx');
  const tools = read('components/production-tools.tsx');

  // 三态入口：SourceReview（成功/失败/部分成功都渲染它）与产物期 ProductionTools 各有一个入口。
  assert.match(tools, /重新导入资料/, '资料预览界面必须有重新导入入口');
  assert.match(tools, /<ReimportModal /, '预览界面挂载弹窗');
  assert.match(tools, /setReimportOpen\(true\)/, '入口打开弹窗');
  const productionToolsPart = tools.slice(tools.indexOf('export function ProductionTools'));
  assert.match(productionToolsPart, /重新导入资料/, '产物期（已有分镜/语音/成片）也有入口');

  // 提交字段与新建一致：只发 file/text/importMode + 定稿的两个可选字段，不发配置字段。
  assert.match(modal, /form\.set\('file', file\)/);
  assert.match(modal, /form\.set\('text', text\)/);
  assert.match(modal, /form\.set\('importMode', importMode\)/);
  assert.ok(!/form\.set\('name'/.test(modal), '不得发送项目名称');
  assert.ok(!/form\.set\('styleId'/.test(modal), '不得发送风格');
  assert.ok(!/form\.set\('aspectRatio'/.test(modal), '不得发送画幅');
  assert.ok(!/form\.set\('brandKitId'/.test(modal), '不得发送品牌套件');

  // 防重复提交：进行中忽略再次点击；确认按钮与表单在 submitting 时禁用。
  assert.match(modal, /if \(submitting\) return;/, 'submit 入口必须挡重复点击');
  assert.match(modal, /disabled=\{submitting\}/);

  // 确认文案：固定说明（配置保留 + 失败保留旧资料）与失败零副作用路径。
  assert.match(modal, /解析失败时保留原有资料/, '失败保留旧资料要写明');
  assert.match(modal, /项目名称、画幅、风格和声音配置保持不变/, '配置保留要写明');
  assert.match(modal, /取消/, '必须有取消');
  assert.match(modal, /确认重新导入/, '必须有确认');

  // 成功后才刷新：onReplaced 只在 POST 成功路径调用，失败路径只展示 error。
  const submitBody = modal.slice(modal.indexOf('async function submit'));
  assert.match(submitBody, /onReplaced\(/, '成功回调');
  assert.match(submitBody, /setError\(cause instanceof Error/, '失败展示错误、不刷新');
});
