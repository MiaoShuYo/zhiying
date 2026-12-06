import { openDemoProject } from '@/lib/demo-experience';

export const runtime = 'nodejs';

/** POST /api/demo/open：复制体验示例为独立可编辑项目（字段契约见 doc/V1.9.4_issues.md #470）。 */
export async function POST() {
  return openDemoProject();
}
