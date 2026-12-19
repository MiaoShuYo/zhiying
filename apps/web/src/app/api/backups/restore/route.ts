import { importBackup, restoreErrorBody } from '@/lib/backups';
import { requireConfirmation } from '@/lib/confirm';
export const runtime = 'nodejs';
export async function POST(request: Request) {
  try {
    const result = await importBackup(request, sha256 => {
      const confirmation = requireConfirmation(request, 'backup.import', { sha256 }, {
        summary: '导入此项目包并创建新项目',
        affected: ['新项目'],
      });
      return confirmation.ok ? undefined : confirmation.response;
    });
    return typeof result === 'string' ? Response.json({ id: result }) : result;
  }
  catch (error) { return Response.json(restoreErrorBody(error), { status: 400 }); }
}
