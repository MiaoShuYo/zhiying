import { after } from 'next/server';
import { claimSourceReplace, runSourceReplace, sourceReplaceImpact } from '@/lib/source-replace';

export const runtime = 'nodejs';

/** 确认弹窗用：当前资料 + 影响面 + 可否替换（GET /source/replace）。 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const impact = await sourceReplaceImpact(id);
  if (!impact) return Response.json({ error: '项目不存在' }, { status: 404 });
  return Response.json(impact);
}

/**
 * 执行重新导入（POST /source/replace，multipart）：暂存→解析→校验→原子替换，202 异步。
 * 同步失败：400 校验 / 404 不存在 / 409（project_busy 并发或忙碌、stale_source 过期提交）。
 * 异步解析失败：job 落 failed、状态回滚，经 GET /source 的 replace.error 展示，旧资料零改动。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return Response.json({ error: '请求必须是 multipart/form-data' }, { status: 400 });
  }
  const file = form.get('file') instanceof File ? (form.get('file') as File) : null;
  const claim = await claimSourceReplace(id, {
    file,
    text: String(form.get('text') ?? ''),
    importMode: String(form.get('importMode') ?? '') || undefined,
    expectedUpdatedAt: String(form.get('expectedUpdatedAt') ?? '') || undefined,
    invalidateStoryboard: form.get('invalidateStoryboard') === 'true',
  });
  if (!claim.ok) return Response.json({ error: claim.error, code: claim.code }, { status: claim.status });
  after(() =>
    runSourceReplace({
      jobId: claim.jobId,
      projectId: id,
      stagingId: claim.stagingId,
      previousStatus: claim.previousStatus,
      importMode: claim.importMode,
      invalidateStoryboard: claim.invalidateStoryboard,
      stagedFile: claim.stagedFile,
      text: claim.text,
    }),
  );
  return Response.json({ ok: true, status: 'extracting', jobId: claim.jobId }, { status: 202 });
}
