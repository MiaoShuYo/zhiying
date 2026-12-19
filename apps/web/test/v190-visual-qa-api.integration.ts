import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

async function main() {
  const repo = process.cwd();
  const sandbox = resolve(repo, 'data', `test-v190-visual-qa-api-${randomUUID()}`);
  const projectId = `qa_api_${randomUUID().replaceAll('-', '')}`;
  const completedJobId = `render_completed_${randomUUID().replaceAll('-', '')}`;
  const failedJobId = `render_failed_${randomUUID().replaceAll('-', '')}`;
  const oldCwd = process.cwd();
  const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p6sAAAAASUVORK5CYII=', 'base64');
  let db: { $disconnect(): Promise<void> } | undefined;
  await mkdir(join(sandbox, 'apps/web/public/audio'), { recursive: true });
  await mkdir(join(sandbox, 'data'), { recursive: true });
  process.env.DATABASE_URL = `file:${join(sandbox, 'test.db').replaceAll('\\', '/')}`;
  const sql = execFileSync(process.execPath, [
    join(repo, 'apps/web/node_modules/prisma/build/index.js'), 'migrate', 'diff', '--from-empty',
    '--to-schema-datamodel', join(repo, 'apps/web/prisma/schema.prisma'), '--script',
  ], { env: process.env, encoding: 'utf8' });
  const database = new DatabaseSync(join(sandbox, 'test.db'));
  database.exec(sql);
  database.close();
  process.chdir(join(sandbox, 'apps/web'));

  try {
    const modules = await import('../src/lib/db');
    db = modules.db;
    const { GET } = await import('../src/app/api/projects/[id]/visual-qa/route');
    const project = await modules.db.project.create({ data: { id: projectId, name: 'V1.9 Visual QA API', status: 'rendered' } });
    await modules.db.job.createMany({ data: [
      { id: completedJobId, projectId: project.id, kind: 'render', status: 'completed' },
      { id: failedJobId, projectId: project.id, kind: 'render', status: 'failed' },
    ] });
    const completedDir = join(sandbox, 'data/projects', projectId, 'output/visual-qa', completedJobId);
    const failedDir = join(sandbox, 'data/projects', projectId, 'output/visual-qa', failedJobId);
    await mkdir(join(completedDir, 'after'), { recursive: true });
    await mkdir(failedDir, { recursive: true });
    await writeFile(join(completedDir, 'report.json'), JSON.stringify({ completed: true, qualityPassed: false, findings: [{ code: 'density-over-budget', sceneId: 'sample' }] }));
    await writeFile(join(completedDir, 'preflight-report.json'), JSON.stringify({ phase: 'preflight', findings: [] }));
    await writeFile(join(completedDir, 'contact-sheet.html'), '<!doctype html><img src="after/frame-000000.png">');
    await writeFile(join(completedDir, 'motion-strip.html'), '<!doctype html><img src="after/frame-000000.png">');
    await writeFile(join(completedDir, 'after/frame-000000.png'), tinyPng);
    await writeFile(join(failedDir, 'report.json'), JSON.stringify({ completed: true, findings: [] }));

    const params = (id = projectId) => ({ params: Promise.resolve({ id }) });
    const request = (query: string, id = projectId) => new Request(`http://localhost/api/projects/${id}/visual-qa${query}`);
    const reportResponse = await GET(request(`?jobId=${completedJobId}`), params());
    assert.equal(reportResponse.status, 200);
    const body = await reportResponse.json() as { jobId: string; report: { completed: boolean; qualityPassed: boolean } };
    assert.equal(body.jobId, completedJobId);
    assert.equal(body.report.completed, true);
    assert.equal(body.report.qualityPassed, false, 'completed artifact delivery is not interpreted as a visual pass');

    for (const filename of ['preflight-report.json', 'contact-sheet.html', 'motion-strip.html']) {
      const response = await GET(request(`?jobId=${completedJobId}&file=${filename}`), params());
      assert.equal(response.status, 200, `${filename} is available`);
      if (filename.endsWith('.html')) {
        assert.match(response.headers.get('content-security-policy') ?? '', /sandbox; default-src 'none'; img-src 'self'/);
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
        assert.match(await response.text(), new RegExp(`/api/projects/${projectId}/visual-qa\\?jobId=${completedJobId}\\&file=after%2Fframe-000000.png`));
      } else assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    }
    const pngResponse = await GET(request(`?jobId=${completedJobId}&file=after%2Fframe-000000.png`), params());
    assert.equal(pngResponse.status, 200);
    assert.match(pngResponse.headers.get('content-type') ?? '', /image\/png/);
    assert.deepEqual(Buffer.from(await pngResponse.arrayBuffer()), tinyPng);

    for (const query of [
      `?jobId=${failedJobId}`,
      '?jobId=render_missing_job',
      `?jobId=${completedJobId}&file=after%2Fframe-999999.png`,
    ]) {
      const response = await GET(request(query), params());
      assert.equal(response.status, 404, `${query} returns not found`);
    }
    for (const file of ['../report.json', 'after%2F..%2F..%2Fsecret.txt', 'final.mp4', 'report-private.json']) {
      const response = await GET(request(`?jobId=${completedJobId}&file=${file}`), params());
      assert.equal(response.status, 400, `${file} is rejected as invalid or non-whitelisted`);
    }
    const absentProject = await GET(request('?jobId=render_missing_job', 'missing-project'), params('missing-project'));
    assert.equal(absentProject.status, 404);
    console.log('PASS: #119 Visual QA API serves completed reports/HTML/PNG, rewrites image URLs, and rejects incomplete/missing/traversal/non-whitelisted requests.');
  } finally {
    await db?.$disconnect();
    process.chdir(oldCwd);
    await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(error => {
      console.warn(`[cleanup] temporary visual QA API sandbox kept: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
