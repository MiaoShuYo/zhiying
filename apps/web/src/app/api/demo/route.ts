import { missingBundleFiles, readManifest, renderCheck } from '@/lib/demo-experience';

export const runtime = 'nodejs';

/** GET /api/demo：首页按钮可用性 + 缺件清单 + 示例元数据 + 渲染组件警示。 */
export async function GET() {
  const manifest = await readManifest();
  const missing = await missingBundleFiles(manifest);
  return Response.json({
    available: missing.length === 0,
    missing,
    demo: manifest
      ? { name: manifest.name, sceneCount: manifest.sceneCount, durationSeconds: manifest.durationSeconds, license: manifest.license }
      : null,
    render: renderCheck(),
  });
}
