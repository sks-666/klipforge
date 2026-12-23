import fs from 'node:fs';
import path from 'node:path';
import type { Project } from '@prisma/client';
import { prisma } from '../lib/prisma';
import { CLIPS_STORAGE_DIR, UPLOADS_STORAGE_DIR } from './clipping.pipeline';

function uploadFilename(sourceUrl: string | null) {
  const upload = sourceUrl?.split('/media/uploads/')[1]?.split(/[?#]/)[0];
  if (!upload) return null;
  try {
    const filename = decodeURIComponent(upload);
    return filename === path.basename(filename) && filename !== '.' && filename !== '..' ? filename : null;
  } catch {
    return null;
  }
}

async function filesForProjects(projects: Project[]) {
  const projectIds = new Set(projects.map(project => project.id));
  const otherProjects: Project[] = await prisma.project.findMany({
    where: { id: { notIn: [...projectIds] } },
  });
  const sharedUploads = new Set(otherProjects.map(project => uploadFilename(project.source_url)));
  const clips: { id: string }[] = await prisma.clip.findMany({
    where: { project_id: { in: [...projectIds] } },
  });
  const clipIds = new Set(clips.map(clip => clip.id));
  const files = new Set<string>();
  for (const name of fs.readdirSync(UPLOADS_STORAGE_DIR)) {
    if (!sharedUploads.has(name) && projects.some(project =>
      name.startsWith(project.id + '.') || name.startsWith(project.id + '_')
    )) files.add(path.join(UPLOADS_STORAGE_DIR, name));
  }
  for (const project of projects) {
    const upload = uploadFilename(project.source_url);
    if (upload && !sharedUploads.has(upload)) files.add(path.join(UPLOADS_STORAGE_DIR, upload));
  }
  for (const name of fs.readdirSync(CLIPS_STORAGE_DIR)) {
    if (clipIds.has(name.split('.')[0])) files.add(path.join(CLIPS_STORAGE_DIR, name));
  }
  return [...files].filter(file => fs.existsSync(file));
}

export function projectFiles(project: Project) {
  return filesForProjects([project]);
}

function measureFiles(files: string[]) {
  const inodes = new Map<string, { blocks: number; links: number; selected: number }>();
  for (const file of files) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    const key = `${stat.dev}:${stat.ino}`;
    const entry = inodes.get(key);
    if (entry) entry.selected++;
    else inodes.set(key, { blocks: stat.blocks, links: stat.nlink, selected: 1 });
  }
  return [...inodes.values()].reduce((bytes, file) =>
    bytes + (file.links === file.selected ? file.blocks * 512 : 0), 0);
}

export async function estimateProjectPurge(projects: Project[]) {
  const files = await filesForProjects(projects);
  return { files: files.length, bytes: measureFiles(files) };
}

async function deleteProjectRecords(project: Project) {
  const { id } = project;
  const clips = await prisma.clip.findMany({ where: { project_id: id } });
  const finals = clips.length ? await prisma.finalVideo.findMany({}) : [];
  const clipIds = new Set(clips.map((c: any) => c.id));
  const assetIds = new Set<string>([
    ...(project.source_asset_id ? [project.source_asset_id] : []),
    ...finals.filter((fv: any) => clipIds.has(fv.clip_id)).map((fv: any) => fv.asset_id),
  ]);
  for (const clipId of clipIds) await prisma.finalVideo.deleteMany({ where: { clip_id: clipId } });
  await prisma.clip.deleteMany({ where: { project_id: id } });
  await prisma.transcript.deleteMany({ where: { project_id: id } });
  await prisma.shareLink.deleteMany({ where: { project_id: id } });
  await prisma.share.deleteMany({ where: { project_id: id } });
  await prisma.project.deleteMany({ where: { id } });
  for (const assetId of assetIds) {
    const projectRef = await prisma.project.findFirst({ where: { source_asset_id: assetId } });
    const exportRef = await prisma.finalVideo.findFirst({ where: { asset_id: assetId } });
    if (!projectRef && !exportRef) await prisma.asset.deleteMany({ where: { id: assetId } });
  }
}

let purgeInProgress = false;

export async function purgeProjects(projects: Project[]) {
  if (purgeInProgress) throw new Error('A permanent deletion is already in progress.');
  purgeInProgress = true;
  try {
    return await deleteProjects(projects);
  } finally {
    purgeInProgress = false;
  }
}

async function deleteProjects(projects: Project[]) {
  const files = await filesForProjects(projects);
  const estimatedBytes = measureFiles(files);
  await prisma.project.updateMany({
    where: { id: { in: projects.map(project => project.id) }, workspace_id: projects[0].workspace_id, deleted_at: null },
    data: { deleted_at: new Date() },
  });

  let bytesFreed = 0;
  let filesDeleted = 0;
  try {
    for (const file of files) {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      fs.unlinkSync(file);
      bytesFreed += stat.size;
      filesDeleted++;
    }
  } catch (error) {
    // Keep the projects accessible for a retry when a file could not be removed.
    for (const project of projects) {
      if (!project.deleted_at) {
        await prisma.project.updateMany({ where: { id: project.id }, data: { deleted_at: null } });
      }
    }
    throw error;
  }

  for (const project of projects) await deleteProjectRecords(project);
  return { filesDeleted, bytesFreed, estimatedBytes };
}

export function purgeProject(project: Project) {
  return purgeProjects([project]);
}
