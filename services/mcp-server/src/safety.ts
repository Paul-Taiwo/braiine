import type { Claims } from "@one-brain/contracts";
import { folderSubtreeIds } from "@one-brain/db";
import { prisma, type HiddenResources } from "@one-brain/ingest-service";

export type AclRule = {
  resourceType: string;
  resourceId: string;
  subjectType: string;
  subjectId: string;
  effect: "allow" | "deny";
};

const EMAIL_REGEX = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE_REGEX = /(?<![\w])(?:\+\d{1,3}(?:[\s.-]?\d){9,12}|\(\d{3}\)[\s.-]?\d{3}[\s.-]\d{4}|\d{3}[\s.-]\d{3}[\s.-]\d{4})(?![\w])/g;
// Word boundaries miss UUIDs after an underscore (for example evt_<uuid>).
// Guard against adjacent hex instead, so numeric UUID groups stay intact.
const UUID_REGEX = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;


export async function loadAclRules(tenantId: string, claims: Claims): Promise<AclRule[]> {
  const rows = await prisma.aclRule.findMany({
    where: {
      tenantId,
      subjectId: { in: [claims.sub, "*"] },
      subjectType: { in: ["principal", "*"] }
    },
    select: {
      resourceType: true,
      resourceId: true,
      subjectType: true,
      subjectId: true,
      effect: true
    }
  });

  return rows as AclRule[];
}

function isDenied(rules: AclRule[], resourceType: string, resourceId: string): boolean {
  return rules.some(
    (rule) =>
      rule.effect === "deny" &&
      (rule.resourceType === resourceType || rule.resourceType === "*") &&
      (rule.resourceId === resourceId || rule.resourceId === "*")
  );
}

export function enforceToolAcl(rules: AclRule[], tool: string): void {
  if (isDenied(rules, "tool", tool)) {
    throw new Error(`ACL deny for tool ${tool}`);
  }
}

export function deniedResources(rules: AclRule[], resourceType: string): { all: boolean; ids: string[] } {
  const relevant = rules.filter((rule) =>
    rule.effect === "deny" && (rule.resourceType === resourceType || rule.resourceType === "*"));
  const all = relevant.some((rule) => rule.resourceId === "*");
  return {
    all,
    ids: all ? [] : [...new Set(relevant.map((rule) => rule.resourceId))]
  };
}

export async function loadHiddenResources(tenantId: string, claims: Claims): Promise<HiddenResources> {
  const rules = await loadAclRules(tenantId, claims);
  const artifacts = deniedResources(rules, "artifact");
  const folders = deniedResources(rules, "folder");
  return {
    allArtifacts: artifacts.all, artifactIds: artifacts.ids, allFolders: folders.all,
    folderIds: folders.all ? [] : await folderSubtreeIds(prisma, tenantId, folders.ids)
  };
}

export function postFilterByAcl<T extends { id?: string }>(rules: AclRule[], type: string, items: T[]): T[] {
  return items.filter((item) => {
    const id = item.id ?? "*";
    return !isDenied(rules, type, String(id));
  });
}

function redactString(value: string): string {
  const uuidSpans = [...value.matchAll(UUID_REGEX)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length
  }));
  const withoutPhones = value.replace(PHONE_REGEX, (match, offset: number) =>
    uuidSpans.some((span) => offset < span.end && offset + match.length > span.start)
      ? match
      : "[REDACTED_PHONE]");
  return withoutPhones.replace(EMAIL_REGEX, "[REDACTED_EMAIL]");
}

export function redactDeep<T>(value: T): T {
  if (typeof value === "string") {
    return redactString(value) as T;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => redactDeep(entry)) as T;
  }

  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactDeep(entry);
    }
    return out as T;
  }

  return value;
}

export type PiiFinding = {
  kind: "email" | "phone";
  confidence: number;
  sample: string;
};

export function detectPiiFindings(value: unknown): PiiFinding[] {
  if (typeof value === "string") {
    const findings: PiiFinding[] = [];
    const uuidSpans = [...value.matchAll(UUID_REGEX)].map((match) => ({
      start: match.index,
      end: match.index + match[0].length
    }));
    for (const match of value.match(EMAIL_REGEX) ?? []) {
      findings.push({ kind: "email", confidence: 0.98, sample: match.slice(0, 32) });
    }

    for (const match of value.matchAll(PHONE_REGEX)) {
      if (uuidSpans.some((span) => match.index < span.end && match.index + match[0].length > span.start))
        continue;
      findings.push({ kind: "phone", confidence: 0.9, sample: match[0].slice(0, 32) });
    }
    return findings;
  }

  if (Array.isArray(value)) {
    return value.flatMap((entry) => detectPiiFindings(entry));
  }

  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).flatMap((entry) => detectPiiFindings(entry));
  }

  return [];
}

