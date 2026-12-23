import Fastify from 'fastify';
import jwt from '@fastify/jwt';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { prisma } from '../lib/prisma';
import { liveRoutes } from '../routes/live.routes';
import { CLIPS_STORAGE_DIR, UPLOADS_STORAGE_DIR } from '../services/clipping.pipeline';

it('removes a saved live clip without deleting media records or affecting other clips', async () => {
  const app = Fastify();
  await app.register(jwt, { secret: 'test-only-secret' });
  liveRoutes(app);
  const workspaceId = randomUUID();
  const headers = { authorization: 'Bearer ' + app.jwt.sign({ workspaceId, role: 'editor' }) };
  const collection = '/api/v1/live/clips';
  const fixtureFiles: string[] = [];

  async function createClip(live: boolean) {
    const id = 'clip_' + randomUUID().replaceAll('-', '');
    const project = await prisma.project.create({
      data: {
        name: 'Test project',
        workspace_id: workspaceId,
        source_url: live ? '/media/uploads/' + id + '.mp4' : 'https://example.com/video.mp4',
        created_by: 'test-user',
      },
    });
    await prisma.clip.create({
      data: { id, project_id: project.id, title: 'Test clip', kind: 'manual', start_ms: 0, end_ms: 1000 },
    });
    return { id, projectId: project.id };
  }

  try {
    const live = await createClip(true);
    const regular = await createClip(false);
    const deleteClip = (id: string, auth = headers) =>
      app.inject({ method: 'DELETE', url: collection + '/' + id, headers: auth });
    expect((await deleteClip(regular.id)).statusCode).toBe(404);
    const otherWorkspace = { authorization: 'Bearer ' + app.jwt.sign({ workspaceId: randomUUID(), role: 'editor' }) };
    expect((await deleteClip(live.id, otherWorkspace)).statusCode).toBe(404);

    const extraId = randomUUID();
    await prisma.clip.create({
      data: { id: extraId, project_id: live.projectId, title: 'Another edit', kind: 'manual', start_ms: 0, end_ms: 500 },
    });
    expect((await deleteClip(live.id)).statusCode).toBe(409);
    await prisma.clip.deleteMany({ where: { id: extraId } });

    expect((await deleteClip(live.id)).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: collection, headers })).json()).toEqual({ clips: [] });
    expect(await prisma.clip.findUnique({ where: { id: live.id } })).toBeTruthy();
    expect((await prisma.project.findUnique({ where: { id: regular.projectId } })).deleted_at).toBeNull();

    const removed = await app.inject({ method: 'GET', url: collection + '?includeRemoved=1', headers });
    expect(removed.json().clips).toEqual([expect.objectContaining({ id: live.id, removed: true })]);
    const upload = path.join(UPLOADS_STORAGE_DIR, live.id + '.mp4');
    const render = path.join(CLIPS_STORAGE_DIR, live.id + '.mp4');
    const cache = path.join(CLIPS_STORAGE_DIR, live.id + '.src.mp4');
    const unrelated = path.join(CLIPS_STORAGE_DIR, regular.id + '.mp4');
    fixtureFiles.push(upload, render, cache, unrelated);
    for (const file of fixtureFiles) await fs.writeFile(file, 'test media', { flag: 'wx' });
    const purge = await deleteClip(live.id + '?files=1');
    expect(purge.statusCode).toBe(200);
    expect(purge.json()).toMatchObject({ filesDeleted: 3, bytesFreed: 30 });
    for (const file of [upload, render, cache]) await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(unrelated, 'utf8')).toBe('test media');
    expect(await prisma.clip.findUnique({ where: { id: live.id } })).toBeNull();
  } finally {
    await Promise.all(fixtureFiles.map(file => fs.rm(file, { force: true })));
    await app.close();
  }
});

it.each(['live', 'projects'] as const)('previews and confirms permanent deletion of multiple %s items', async scope => {
  const app = Fastify();
  await app.register(jwt, { secret: 'test-only-secret' });
  liveRoutes(app);
  const workspaceId = randomUUID();
  const headers = { authorization: 'Bearer ' + app.jwt.sign({ workspaceId, role: 'editor' }) };
  const fixtureFiles: string[] = [];
  const selected: string[] = [];
  const projectIds: string[] = [];
  const shared = 'clip_' + randomUUID().replaceAll('-', '') + '.mp4';
  const protectedUpload = 'clip_' + randomUUID().replaceAll('-', '') + '.mp4';

  async function writeFixture(directory: string, name: string) {
    const file = path.join(directory, name);
    await fs.writeFile(file, Buffer.alloc(8192, 1), { flag: 'wx' });
    fixtureFiles.push(file);
    return file;
  }

  try {
    const sourceNames = scope === 'live' ? [protectedUpload, shared] : [shared, shared];
    for (const name of sourceNames) {
      const clipId = scope === 'live' ? name.slice(0, -4) : randomUUID();
      const project = await prisma.project.create({
        data: { name: 'Batch fixture', workspace_id: workspaceId, source_url: '/media/uploads/' + name, created_by: 'test-user' },
      });
      await prisma.clip.create({
        data: { id: clipId, project_id: project.id, title: 'Batch clip', kind: 'manual', start_ms: 0, end_ms: 1000 },
      });
      projectIds.push(project.id);
      selected.push(scope === 'live' ? clipId : project.id);
      await writeFixture(CLIPS_STORAGE_DIR, clipId + '.mp4');
    }
    await prisma.project.create({
      data: { name: 'Keep source', workspace_id: randomUUID(), source_url: '/media/uploads/' + protectedUpload, created_by: 'test-user' },
    });
    const preserved = await writeFixture(UPLOADS_STORAGE_DIR, protectedUpload);
    await writeFixture(UPLOADS_STORAGE_DIR, shared);
    const call = (action: string, ids: string[]) => app.inject({
      method: 'POST', url: '/api/v1/bulk-delete/' + scope + '/' + action, payload: { ids }, headers,
    });
    const invalid = await call('confirm', [...selected, randomUUID()]);
    expect(invalid.statusCode).toBe(404);
    const preview = await call('preview', selected);
    expect(preview.statusCode).toBe(200);
    expect(preview.json().files).toBe(3);
    expect(preview.json().bytes).toBeGreaterThan(0);
    for (const file of fixtureFiles) await fs.access(file);
    const confirmed = await call('confirm', selected);
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json()).toMatchObject({
      deleted: 2, filesDeleted: 3, estimatedBytes: preview.json().bytes,
    });
    for (const id of projectIds) expect(await prisma.project.findUnique({ where: { id } })).toBeNull();
    for (const file of fixtureFiles.filter(file => file !== preserved)) {
      await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    await fs.access(preserved);
  } finally {
    await Promise.all(fixtureFiles.map(file => fs.rm(file, { force: true })));
    await app.close();
  }
});
