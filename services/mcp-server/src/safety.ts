import type { Claims } from "@one-brain/contracts";
import { prisma } from "@one-brain/ingest-service";

export type AclRule = {
  resourceType: string;
  resourceId: string;
  subjectType: string;
  subjectId: string;
  effect: "allow" | "deny";
};

const EMAIL_REGEX = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE_REGEX = /\b\+?[0-9][0-9\-\s()]{8,}[0-9]\b/g;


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

export function postFilterByAcl<T extends { id?: string }>(rules: AclRule[], type: string, items: T[]): T[] {
  return items.filter((item) => {
    const id = item.id ?? "*";
    return !isDenied(rules, type, String(id));
  });
}

function redactString(value: string): string {
  return value.replace(EMAIL_REGEX, "[REDACTED_EMAIL]").replace(PHONE_REGEX, "[REDACTED_PHONE]");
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
    for (const match of value.match(EMAIL_REGEX) ?? []) {
      findings.push({ kind: "email", confidence: 0.98, sample: match.slice(0, 32) });
    }

    for (const match of value.match(PHONE_REGEX) ?? []) {
      const digits = match.replace(/\D/g, "");
      const hasPhoneFormatting = /[+\-\s()]/.test(match);
      if (digits.length >= 10 && digits.length <= 15 && hasPhoneFormatting) {
        findings.push({ kind: "phone", confidence: 0.9, sample: match.slice(0, 32) });
      }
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

