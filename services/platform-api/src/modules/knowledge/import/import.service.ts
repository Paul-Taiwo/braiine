import { Injectable, BadRequestException,
  ServiceUnavailableException, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { enqueueArtifactIndexJob } from '../index-enqueuer.js';
import { mimeTypeFromExtension, parseSkillFrontmatter } from '@one-brain/ingest-service';
import { commitSkillImport, ContinuityWriteError, dispatchArtifactOutbox,
  prepareSkillImport, queueArtifactStorageCleanup,
  releaseArtifactStorageCleanup } from '@one-brain/continuity-writes';
import { deleteObject, putObject } from '@one-brain/storage';
import { PrismaService } from '../../../infra/prisma/prisma.service.js';
import { throwContinuityHttpError } from '../continuity-http-error.js';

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

function importId(prefix: string, tenantId: string, userId: string,
  operationId: string, path: string): string {
  return `${prefix}_${createHash('sha256').update(JSON.stringify([
    tenantId, userId, operationId, path,
  ])).digest('hex').slice(0, 32)}`;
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
    input: { sourceUrl: string; scopeType?: string; scopeId?: string;
      name?: string; description?: string; operationId?: string },
    personalTenantId?: string,
  ): Promise<{ folderId: string; fileCount: number; sourceCommitSha: string | null }> {
    if (!input.operationId || input.operationId.length > 220) {
      throw new BadRequestException('A bounded operation ID is required');
    }
    const scopeType = input.scopeType ?? 'individual';
    if (!['individual', 'org', 'project'].includes(scopeType)) {
      throw new BadRequestException('Invalid import scope');
    }
    if (scopeType === 'project' && !input.scopeId) {
      throw new BadRequestException('A project scope ID is required');
    }
    const effectiveTenantId = (scopeType === 'individual' && personalTenantId)
      ? personalTenantId : tenantId;
    const scopeId = input.scopeId ?? (scopeType === 'org' ? effectiveTenantId : userId);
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

    const skillRootName = input.name ?? (lastSegment(loc.path) || loc.repo);
    const rootFolderId = importId('folder', effectiveTenantId, userId,
      input.operationId, '');
    const folderIdByPath = new Map<string, string>([['', rootFolderId]]);
    const dirSet = new Set<string>();
    for (const blob of blobs) {
      let path = parentPath(blob.relativePath);
      while (path && !dirSet.has(path)) {
        dirSet.add(path);
        path = parentPath(path);
      }
    }
    const sortedDirs = [...dirSet].sort((left, right) => {
      const depth = left.split('/').length - right.split('/').length;
      return depth !== 0 ? depth : left.localeCompare(right);
    });
    const folders = [{ id: rootFolderId, name: skillRootName,
      description: input.description ?? null, parentId: null as string | null }];
    for (const dir of sortedDirs) {
      const parentId = folderIdByPath.get(parentPath(dir));
      if (!parentId) throw new BadRequestException('The imported folder tree is invalid');
      const id = importId('folder', effectiveTenantId, userId,
        input.operationId, dir);
      folders.push({ id, name: lastSegment(dir), description: null, parentId });
      folderIdByPath.set(dir, id);
    }
    const fetched = [];
    for (const blob of blobs) {
      const name = lastSegment(blob.relativePath);
      const content = await this.fetchBlob(loc.owner, loc.repo, blob.sha);
      const folderId = folderIdByPath.get(parentPath(blob.relativePath));
      if (!folderId) throw new BadRequestException('The imported folder tree is invalid');
      const id = importId('art', effectiveTenantId, userId,
        input.operationId, blob.relativePath);
      const parsedMeta = JSON.parse(JSON.stringify(parseSkillFrontmatter(content))) as Record<string, unknown>;
      fetched.push({ id, name, content, folderId,
        description: name === 'SKILL.md' ? content.slice(0, 200)
          : typeof parsedMeta.description === 'string' ? parsedMeta.description : null,
        mimeType: mimeTypeFromExtension(name) ?? 'text/plain',
        contentHash: createHash('sha256').update(content).digest('hex'),
        sizeBytes: Buffer.byteLength(content, 'utf-8'), parsedMeta });
    }
    const staged = fetched.map((file) => ({ ...file,
      storageKey: `${effectiveTenantId}/artifacts/${file.id}/revisions/${randomUUID()}`,
      shouldIndex: file.mimeType.startsWith('text/') }));
    const stagedKeys: string[] = [];
    let result: { folderId: string; fileCount: number; sourceCommitSha: string | null };
    try {
      for (const file of staged) {
        await queueArtifactStorageCleanup(effectiveTenantId, file.storageKey);
        stagedKeys.push(file.storageKey);
        await putObject(file.storageKey, file.content, file.mimeType);
      }
      const prepared = prepareSkillImport({ tenantId: effectiveTenantId, rootFolderId,
        sourceUrl: input.sourceUrl, sourceCommitSha,
        scope: { scopeType: scopeType as 'individual' | 'org' | 'project', scopeId },
        folders, artifacts: staged.map((file) => ({ id: file.id, name: file.name,
          description: file.description, folderId: file.folderId,
          mimeType: file.mimeType, storageKey: file.storageKey,
          contentHash: file.contentHash, sizeBytes: file.sizeBytes,
          parsedMeta: file.parsedMeta, shouldIndex: file.shouldIndex })),
        operationKey: `web:skill-import:${input.operationId}`,
        principal: { kind: 'user', userId } });
      result = await commitSkillImport(prepared);
    } catch (error) {
      await Promise.all(stagedKeys.map((key) =>
        releaseArtifactStorageCleanup(effectiveTenantId, key)));
      await dispatchArtifactOutbox({ tenantId: effectiveTenantId,
        enqueueIndex: enqueueArtifactIndexJob, deleteObject }).catch((cleanupError: unknown) => {
        this.logger.warn(`Could not dispatch import cleanup: ${(cleanupError as Error).message}`);
      });
      if (error instanceof ContinuityWriteError) {
        throwContinuityHttpError(error);
      }
      if (error instanceof BadRequestException) throw error;
      throw new ServiceUnavailableException('Skill import failed before commit');
    }
    await dispatchArtifactOutbox({ tenantId: effectiveTenantId,
      enqueueIndex: enqueueArtifactIndexJob, deleteObject }).catch((error: unknown) => {
      this.logger.warn(`Could not dispatch import work: ${(error as Error).message}`);
    });
    return { folderId: result.folderId, fileCount: result.fileCount,
      sourceCommitSha: result.sourceCommitSha };
  }
}
