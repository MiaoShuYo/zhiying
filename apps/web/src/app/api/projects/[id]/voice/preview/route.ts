import { db } from '@/lib/db';
import { StoryboardSchema } from '@m2v/schema';
import { readFile, copyFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readPronunciationRules } from '@/lib/pronunciation';
import { readLocalLlmConfig } from '@/lib/local-llm-config';
import { resolveSynthesisEngine } from '@/lib/mimo-tts';
export const runtime = 'nodejs';
const PYTHON_SYNTHESIS_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params, body = await request.json();
    const project = await db.project.findUniqueOrThrow({ where: { id } });
    const board = StoryboardSchema.parse(JSON.parse(project.storyboardJson ?? '{}'));
    const scene = board.scenes.find(scene => scene.id === body.sceneId);
    if (!scene || typeof body.text !== 'string' || !body.text.trim() || !scene.narration.includes(body.text) || body.text.length > 500) throw new Error('请选择当前旁白中的 1 到 500 个字符试听');
    let voiceId = project.voiceId;
    if (!voiceId) voiceId = JSON.parse(await readFile(resolve(process.cwd(), '../../data/settings/general-voice.json'), 'utf8')).voiceId;
    // #468: 试听与任务共用同一引擎解析；在线缺配置给出明确缺项（400），不静默回退本地。
    const engine = await resolveSynthesisEngine();
    const form = new FormData(); form.set('text', body.text); form.set('voice_id', voiceId!); form.set('speed', String(scene.speechSpeed ?? body.speed ?? 1)); form.set('sentence_pause', String(scene.sentencePause ?? .12));
    form.set('pronunciation_scopes', JSON.stringify([await readPronunciationRules(), board.pronunciationRules ?? [], (scene.pronunciationOverrides ?? []).filter(rule => !rule.occurrence)]));
    const llm = readLocalLlmConfig();
    form.set('pronunciation_base', llm.baseUrl); form.set('pronunciation_model', llm.model); form.set('pronunciation_keep_alive', llm.keepAlive); form.set('pronunciation_num_ctx', String(llm.numCtx)); form.set('pronunciation_stream', String(llm.stream)); form.set('pronunciation_concurrency', String(llm.maxConcurrency)); form.set('pronunciation_lock_dir', llm.lockDir);
    if (engine.provider === 'mimo') { form.set('provider', 'mimo'); form.set('mimo_base_url', engine.baseUrl); form.set('mimo_api_key', engine.apiKey); }
    const response = await fetch(`${process.env.PYTHON_SERVICE_URL ?? 'http://127.0.0.1:8000'}/synthesize`, { method: 'POST', body: form, signal: AbortSignal.timeout(PYTHON_SYNTHESIS_TIMEOUT_MS) });
    const result = await response.json(); if (!response.ok || !result.audioPath) throw new Error(result.detail ?? result.error ?? '试听生成失败');
    const audioRoot = resolve(process.cwd(), 'public/audio'); await mkdir(audioRoot, { recursive: true });
    const filename = `${id}-preview-${randomUUID()}.wav`; await copyFile(result.audioPath, join(audioRoot, filename));
    return Response.json({ src: `/audio/${filename}` });
  } catch (error) {
    // MimoSettingsError（缺地址/Key）也走这里：400 + 明确缺项文案，前端直接展示。
    return Response.json({ error: error instanceof Error ? error.message : '试听失败' }, { status: 400 });
  }
}
