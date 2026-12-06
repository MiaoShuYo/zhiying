/**
 * V1.9.4 #470 免模型体验项目（前端）：首页入口与旁白录音提示的源码契约断言。
 * 组件交互（点开副本、跳转、缺件报错）由 QA 真机 DEMO-01..05 覆盖；这里锁住
 * 字段消费、防重复、错误透传与提示条件，防止后续改动悄悄破坏契约。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (relative: string) => readFileSync(resolve(process.cwd(), 'apps/web/src', relative), 'utf8');

test('#470 首页入口：GET /api/demo 探测 + POST /api/demo/open 打开副本（定稿路径），字段按 Bruce 定稿', () => {
  const dashboard = read('components/dashboard.tsx');

  // 探测：GET /api/demo，仅在接口存在时显示入口（旧后端优雅隐藏）。
  assert.match(dashboard, /fetch\('\/api\/demo', \{ cache: 'no-store' \}\)/, '探测请求按定稿路径');
  assert.match(dashboard, /demoProbe && <button/, '探测成功才渲染入口');

  // #470 DEMO-03：available:false 时缺件清单必须页面可见（不只 title 悬浮），含自检链接。
  assert.match(dashboard, /demoProbe && !demoProbe\.available && <p className="error-box" role="alert">体验项目示例资源缺失：\{demoProbe\.missing\.join\('、'\)/, '缺件清单可见文案');
  assert.match(dashboard, /修复后重试。<Link href="\/environment">去环境自检<\/Link>/, '可见文案带自检链接');

  // 打开：POST /api/demo/open（已批定稿路径；Chief 裁决实现对齐契约）→ 201 {id} → 跳转项目页。
  assert.match(dashboard, /fetch\('\/api\/demo\/open', \{ method: 'POST' \}\)/, '打开走定稿 /open 路径');
  assert.ok(!/fetch\('\/api\/demo', \{ method: 'POST' \}\)/.test(dashboard), 'POST 不得打到裸 /api/demo（回归锁）');
  assert.match(dashboard, /router\.push\(`\/project\/\$\{result\.id\}`\)/, '成功跳转新副本项目页');

  // 缺件/失败：原样展示后端 error + missing 清单 + 环境自检修复入口，不吞不改写。
  assert.match(dashboard, /缺失：\$\{missing\.join\('、'\)\}/, '422 demo_missing 的 missing 清单要展示');
  assert.match(dashboard, /环境自检/, '失败要给修复入口');
  assert.match(dashboard, /result\.error \?\? `打开体验项目失败/, '后端 error 原样优先');

  // 防重复：进行中忽略再次点击并禁用按钮。
  assert.match(dashboard, /if \(demoBusy\) return;/, 'submit 入口挡重复点击');
  assert.match(dashboard, /disabled=\{demoBusy \|\| !demoProbe\.available\}/, '进行中与示例缺件都禁用');
});

test('#470 渲染组件缺失只警示不拦打开：render.ok 控制警示，render.missing 列清单，不进按钮禁用条件', () => {
  const dashboard = read('components/dashboard.tsx');
  assert.match(dashboard, /renderOk: result\.render\?\.ok !== false/, '消费定稿 render.ok');
  assert.match(dashboard, /renderMissing: list\(result\.render\?\.missing\)/, '消费定稿 render.missing 清单');
  assert.match(dashboard, /!demoProbe\.renderOk && <Link className="text-button" href="\/environment"/, '缺渲染组件挂警示+自检链接');
  assert.match(dashboard, /\$\{demoProbe\.renderMissing\.join\('、'\)\}/, '警示里列出具体缺项');
  // 禁用条件里不能出现 renderOk——缺渲染组件仍可打开（编辑/预览不受影响，导出时再如实报错）。
  const disabledMatch = /disabled=\{([^}]*demoProbe[^}]*)\}/.exec(dashboard);
  assert.ok(disabledMatch, '按钮禁用条件存在');
  assert.ok(!/renderOk/.test(disabledMatch![1]!), `渲染缺件不得禁用打开：${disabledMatch![1]}`);
  assert.match(dashboard, /编辑与预览不受影响/, '警示要说明不拦打开的原因');
});

test('#470 POST 响应按定稿形状消费：201 {id,name,status}；demo_busy 不是后端 code', () => {
  const dashboard = read('components/dashboard.tsx');
  // 201 三字段全部进类型（status 固定 awaiting_review，跳转只依赖 id）。
  assert.match(dashboard, /\{ id\?: string; name\?: string; status\?: string; error\?: string; code\?: string; missing\?: unknown \}/, '201/422 形状进类型');
  assert.match(dashboard, /typeof result\.id !== 'string'/, '跳转只认 id');
  // demoBusy 是纯前端提交中禁用态（Bruce：防重靠按钮禁用），不对应任何后端 code。
  assert.match(dashboard, /if \(demoBusy\) return;/, '前端防重复点击');
  assert.ok(!/demo_busy/.test(dashboard), '不得消费后端 demo_busy（定稿已删除该 code）');
});

test('#470 旁白提示：已有录音或相对保存基线有改动才显示，写明不更新与需重生成', () => {
  const editor = read('components/project-editor.tsx');

  // 提示条件：audioSrc 存在，或旁白 ≠ 上次保存的旁白（改旁白即失效录音引用）。
  assert.match(editor, /if \(scene\.audioSrc\) return '本场景已有录音/, '已有录音分支');
  assert.match(editor, /saved\.scenes\?\.\[safeIndex\]\?\.narration !== scene\.narration/, '相对保存基线的改动分支');
  assert.match(editor, /return null;/, '无录音且无改动不提示');

  // 文案：不更新 + 重新生成语音 + 需配置模型，且以 role=status 可被测试读到。
  assert.match(editor, /修改旁白不会更新这段录音/, '已有录音文案');
  assert.match(editor, /原有录音不会随文本更新/, '改动文案');
  assert.match(editor, /重新生成语音/, '引导重生成');
  assert.match(editor, /需配置模型/, '模型引导（重生成才要求）');
  assert.match(editor, /narrationHint && <p className="hint" role="status">/, '提示渲染在旁白字段处');

  // 提示依赖的行为：改旁白会清掉录音引用（voiceChanged 清 audioSrc），否则提示是撒谎。
  assert.match(editor, /voiceChanged \? \{ audioSrc: undefined/, '改旁白确实失效录音引用');
});

test('#470 边界：体验入口不新建项目表单、不发配置字段、不引入外链', () => {
  const dashboard = read('components/dashboard.tsx');
  // 打开体验项目不携带任何表单字段——副本由服务端从示例包生成。
  const openDemoBody = dashboard.slice(dashboard.indexOf('async function openDemo'), dashboard.indexOf('async function openDemo') + 900);
  assert.ok(!/form\.set/.test(openDemoBody), 'openDemo 不发表单字段');
  assert.ok(!/https?:\/\//.test(openDemoBody), 'openDemo 不含外链（零外网红线）');
  // 入口不干扰既有新建流程。
  assert.match(dashboard, /void openDemo\(\)/, '入口绑定 openDemo 而非 create');
});
