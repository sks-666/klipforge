import type { Clip, Project } from '@prisma/client';
import { prisma } from '../lib/prisma';

export async function listSavedLiveClips(workspaceId: string, includeRemoved = false) {
  const projects: (Project & { clips: Clip[] })[] = await prisma.project.findMany({
    where: {
      workspace_id: workspaceId,
      deleted_at: includeRemoved ? undefined : null,
      source_url: { contains: '/media/uploads/clip_' },
    },
    include: { clips: true },
    orderBy: { created_at: 'desc' },
  });

  return projects.flatMap(project => {
    // Live saves use the same generated ID for the source file and its original clip.
    const id = /^\/media\/uploads\/(clip_[a-f0-9]{32})\.mp4$/.exec(project.source_url ?? '')?.[1];
    if (!id) return [];
    const clip = project.clips.find(candidate => candidate.id === id && candidate.kind === 'manual');
    if (!clip) return [];
    return [{
      id: clip.id, projectId: project.id, title: clip.title, projectTitle: project.name,
      removed: Boolean(project.deleted_at),
    }];
  });
}
