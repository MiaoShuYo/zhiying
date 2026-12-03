import { importBackup, restoreErrorBody } from '@/lib/backups';
import { requireConfirmation } from '@/lib/confirm';
export const runtime = 'nodejs';
export async function POST(request: Request) {
  // #368: importing a .m2v package creates a project from unvalidated external
  // bytes; the execution layer requires a confirmation token bound to this op.
  const confirmation = requireConfirmation(request, 'backup.import', {}, {
    summary: '导入项目包并创建新项目',
    affected: ['新项目'],
  });
  if (!confirmation.ok) return confirmation.response;
  try { return Response.json({ id: await importBackup(request) }); }
  catch (error) { return Response.json(restoreErrorBody(error), { status: 400 }); }
}
