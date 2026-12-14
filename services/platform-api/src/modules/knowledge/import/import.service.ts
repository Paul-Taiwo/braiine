import { Injectable, BadRequestException, ServiceUnavailableException, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { enqueueArtifactIndexJob } from '../index-enqueuer.js';
import { createArtifact, mimeTypeFromExtension } from '@one-brain/ingest-service';
import { deleteObject } from '@one-brain/storage';
import { PrismaService } from '../../../infra/prisma/prisma.service.js';
import { deleteArtifactRows } from '../knowledge-mutations.js';

const GITHUB_TOKEN_ENV = 'GITHUB_IMPORT_TOKEN';
const MAX_FILES_PER_SKILL = 200;
const MAX_FILE_SIZE = 5 * 1024 * 1024;

const DENY_PATH_SEGMENTS = new Set([
  '.git', '.github', 'node_modules', 'dist', 'build', 'out',
  '.next', '.cache', '.turbo', 'target', 'vendor', '__pycache__',
  '.venv', 'venv', '.idea', '.vscode',
]);

const DENY_FILENAMES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json',
  'Cargo.lock', 'poetry.lock', 'Gemfile.lock', 'composer.lock',
  '.DS_Store', 'Thumbs.db',
]);

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.bmp', '.tiff', '.svgz',
  '.pdf', '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar',
  '.exe', '.dll', '.so', '.dylib', '.o', '.a', '.bin', '.wasm',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.mov', '.avi', '.webm', '.wav', '.flac', '.ogg', '.m4a', '.m4v',
  '.class', '.jar', '.war', '.psd', '.ai', '.sketch',
]);

type GitHubLocator = {
  owner: string;
  repo: string;
  ref: string;
  path: string;
};

function parseGitHubUrl(rawUrl: string): GitHubLocator {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new BadRequestException(`Invalid URL: ${rawUrl}`);
  }
  if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') {
    throw new BadRequestException(`Only github.com URLs are supported (got ${url.hostname})`);
  }
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments.length < 2) {
    throw new BadRequestException('GitHub URL must include owner/repo');
  }
  const [owner, repo, kind, ref, ...rest] = segments;
  if (!kind) return { owner, repo, ref: 'HEAD', path: '' };
  if (kind !== 'tree' && kind !== 'blob') {
    return { owner, repo, ref: 'HEAD', path: '' };
  }
  if (!ref) throw new BadRequestException('GitHub URL is missing branch/ref');
  return { owner, repo, ref, path: rest.join('/') };
}

type GhTreeEntry = {
  path: string;
  mode: string;
  type: 'blob' | 'tree' | 'commit';
  sha: string;
  size?: number;
};

type GhTreeResponse = {
  sha: string;
  tree: GhTreeEntry[];
  truncated: boolean;
};

type GhBlob = { content: string; encoding: 'base64' | 'utf-8'; size: number };

type GhCommit = { sha: string };

function lastSegment(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? path : path.slice(idx + 1);
}

function parentPath(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? '' : path.slice(0, idx);
}

function extensionOf(name: string): string {
  const idx = name.lastIndexOf('.');
  return idx === -1 ? '' : name.slice(idx).toLowerCase();
}

@Injectable()
export class SkillImportService {
  private readonly logger = new Logger(SkillImportService.name);

  constructor(private readonly prisma: PrismaService) {}

  private headers(): Record<string, string> {
    const token = process.env[GITHUB_TOKEN_ENV];
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'one-brain-skill-import',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  private async fetchJson<T>(url: string): Promise<T> {
    const response = await fetch(url, { headers: this.headers() });
    if (!response.ok) {
      const body = await response.text();
      if (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0') {
        const hasToken = !!process.env[GITHUB_TOKEN_ENV];
        this.logger.error(
          hasToken
            ? `GitHub API rate limit reached for the configured ${GITHUB_TOKEN_ENV}. Wait for reset or rotate to a token with a higher quota.`
            : `GitHub API rate limit reached. ${GITHUB_TOKEN_ENV} is not set; a fine-grained PAT with no scopes is enough for public repos and raises the limit from 60/hr to 5000/hr.`,
        );
        throw new ServiceUnavailableException('Skill import is temporarily unavailable. Please try again in a few minutes.');
      }
      this.logger.error(`GitHub API ${response.status} for ${url}: ${body.slice(0, 500)}`);
      throw new BadRequestException(`GitHub API ${response.status}: ${body.slice(0, 200)}`);
    }
    return (await response.json()) as T;
  }

  private async fetchBlob(owner: string, repo: string, sha: string): Promise<string> {
    const blob = await this.fetchJson<GhBlob>(`https://api.github.com/repos/${owner}/${repo}/git/blobs/${sha}`);
    if (blob.encoding === 'utf-8') return blob.content;
    const buf = Buffer.from(blob.content, 'base64');
    return buf.toString('utf-8');
  }

  private async resolveCommitSha(loc: GitHubLocator): Promise<string | null> {
    try {
      const commits = await this.fetchJson<GhCommit[]>(
        `https://api.github.com/repos/${loc.owner}/${loc.repo}/commits?sha=${encodeURIComponent(loc.ref)}&per_page=1`,
      );
      return commits[0]?.sha ?? null;
    } catch {
      return null;
    }
  }

  private async listTree(loc: GitHubLocator, treeIsh: string): Promise<GhTreeResponse> {
    const url = `https://api.github.com/repos/${loc.owner}/${loc.repo}/git/trees/${encodeURIComponent(treeIsh)}?recursive=1`;
    return this.fetchJson<GhTreeResponse>(url);
  }

  private isUnderPath(entryPath: string, prefix: string): boolean {
    if (prefix === '') return true;
    return entryPath === prefix || entryPath.startsWith(`${prefix}/`);
  }

  private stripPrefix(entryPath: string, prefix: string): string {
    if (prefix === '') return entryPath;
    if (entryPath === prefix) return '';
    return entryPath.slice(prefix.length + 1);
  }

  private isDenied(relativePath: string, size: number | undefined): boolean {
    if (size !== undefined && size > MAX_FILE_SIZE) return true;
    const segments = relativePath.split('/');
    for (const seg of segments.slice(0, -1)) {
      if (DENY_PATH_SEGMENTS.has(seg)) return true;
    }
    const name = segments[segments.length - 1];
    if (DENY_FILENAMES.has(name)) return true;
    const ext = extensionOf(name);
    if (ext && BINARY_EXTENSIONS.has(ext)) return true;
    return false;
  }

  async importSkill(
    tenantId: string,
    userId: string,
    input: { sourceUrl: string; scopeType?: string; scopeId?: string; name?: string; description?: string },
    personalTenantId?: string,
  ): Promise<{ folderId: string; fileCount: number; sourceCommitSha: string | null }> {
    const loc = parseGitHubUrl(input.sourceUrl);
    const sourceCommitSha = await this.resolveCommitSha(loc);
    const tree = await this.listTree(loc, sourceCommitSha ?? loc.ref);

    if (tree.truncated) {
      throw new BadRequestException(
        'Repository is too large to import via the GitHub Trees API. Try a narrower URL pointing at a specific skill directory.',
      );
    }

    const blobs = tree.tree
      .filter((e) => e.type === 'blob')
      .filter((e) => this.isUnderPath(e.path, loc.path))
      .map((e) => ({ ...e, relativePath: this.stripPrefix(e.path, loc.path) }))
      .filter((e) => e.relativePath.length > 0)
      .filter((e) => !this.isDenied(e.relativePath, e.size));

    if (blobs.length === 0) {
      throw new BadRequestException(`No importable files found at ${input.sourceUrl}`);
    }
    if (blobs.length > MAX_FILES_PER_SKILL) {
      throw new BadRequestException(
        `Skill contains ${blobs.length} importable files; limit is ${MAX_FILES_PER_SKILL}. Narrow the URL to a smaller subdirectory.`,
      );
    }

    const scopeType = input.scopeType ?? 'individual';
    const effectiveTenantId = (scopeType === 'individual' && personalTenantId) ? personalTenantId : tenantId;
    const scopeId = input.scopeId ?? userId;
    const skillRootName = input.name ?? (lastSegment(loc.path) || loc.repo);

    const rootFolderId = `folder_${randomUUID()}`;
    await this.prisma.client.knowledgeFolder.create({
      data: {
        id: rootFolderId,
        tenantId: effectiveTenantId,
        name: skillRootName,
        description: input.description ?? null,
        folderKind: 'skills',
        scopeType,
        scopeId,
        createdBy: userId,
        sourceUrl: input.sourceUrl,
        sourceCommitSha,
        importedAt: new Date(),
      },
    });

    const createdArtifactIds: string[] = [];
    try {
      const folderIdByPath = new Map<string, string>([['', rootFolderId]]);
      const dirSet = new Set<string>();
      for (const b of blobs) {
        let cur = parentPath(b.relativePath);
        while (cur && !dirSet.has(cur)) {
          dirSet.add(cur);
          cur = parentPath(cur);
        }
      }
      const sortedDirs = [...dirSet].sort((a, b) => {
        const dd = a.split('/').length - b.split('/').length;
        return dd !== 0 ? dd : a.localeCompare(b);
      });

      for (const dir of sortedDirs) {
        const parent = folderIdByPath.get(parentPath(dir));
        if (!parent) {
          throw new Error(`Parent folder not found for ${dir}`);
        }
        const id = `folder_${randomUUID()}`;
        await this.prisma.client.knowledgeFolder.create({
          data: {
            id,
            tenantId: effectiveTenantId,
            name: lastSegment(dir),
            description: null,
            folderKind: 'skills',
            scopeType,
            scopeId,
            createdBy: userId,
            parentId: parent,
          },
        });
        folderIdByPath.set(dir, id);
      }

      let fileCount = 0;
      for (const b of blobs) {
        const dir = parentPath(b.relativePath);
        const folderId = folderIdByPath.get(dir)!;
        const name = lastSegment(b.relativePath);
        const content = await this.fetchBlob(loc.owner, loc.repo, b.sha);
        const mime = mimeTypeFromExtension(name) ?? 'text/plain';
        const id = `art_${randomUUID()}`;

        await createArtifact({
          id,
          tenantId: effectiveTenantId,
          name,
          artifactType: 'skill',
          mimeType: mime,
          content,
          visibility: scopeType === 'org' ? 'org' : 'private',
          scope: { scopeType: scopeType as 'individual' | 'org', scopeId },
          storedBy: userId,
          folderId,
          description: name === 'SKILL.md' ? content.slice(0, 200) : undefined,
          index: false,
        });
        await enqueueArtifactIndexJob(effectiveTenantId, id);
        createdArtifactIds.push(id);
        fileCount += 1;
      }

      if (fileCount === 0) {
        await this.prisma.client.knowledgeFolder.delete({ where: { id: rootFolderId } });
        throw new BadRequestException('No supported files found at the URL');
      }

      return { folderId: rootFolderId, fileCount, sourceCommitSha };
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      // A partial import (e.g. a GitHub blob fetch failed mid-way) must not leave a
      // half-built skill tree behind. Roll back artifacts, then the folder subtree.
      try {
        const rows = await this.prisma.client.artifact.findMany({ where: { id: { in: createdArtifactIds } }, select: { storageKey: true } });
        const { uploadStorageKeys } = await deleteArtifactRows(this.prisma, createdArtifactIds, effectiveTenantId);
        await Promise.all(
          [...rows.map((r) => r.storageKey), ...uploadStorageKeys]
            .filter((k): k is string => typeof k === 'string' && k.length > 0)
            .map((k) => deleteObject(k).catch(() => {})),
        );
        await this.prisma.client.knowledgeFolder.delete({ where: { id: rootFolderId } });
      } catch (cleanupErr) {
        this.logger.error(`Import rollback failed for folder ${rootFolderId}: ${(cleanupErr as Error).message}`);
      }
      throw new ServiceUnavailableException('Skill import failed and was rolled back');
    }
  }
}
