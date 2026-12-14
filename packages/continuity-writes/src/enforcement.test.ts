import { ESLint } from "eslint";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const eslint = new ESLint({ cwd: fileURLToPath(new URL("../../../", import.meta.url)) });

describe("continuity write boundary", () => {
  it("rejects direct model writes and raw SQL outside the writer", async () => {
    const source = `
      await prisma.fact.update({ where: { id: "f" }, data: { key: "x" } });
      await tx["convention"]["create"]({ data: { id: "c" } });
      await prisma.$executeRaw\`UPDATE working_state SET version = 2\`;
    `;
    const [result] = await eslint.lintText(source, { filePath: "services/ingest-service/src/rogue.ts" });
    expect(result.messages.filter((message) => message.ruleId === "continuity/no-direct-write"))
      .toHaveLength(3);
  });

  it("allows module writes but rejects a service fixture that has no explicit exception", async () => {
    const source = `await prisma.fact.create({ data: { id: "f" } });`;
    const [allowed] = await eslint.lintText(source,
      { filePath: "packages/continuity-writes/src/fixture.ts" });
    const [blocked] = await eslint.lintText(source,
      { filePath: "services/ingest-service/src/unlisted.test.ts" });
    expect(allowed.messages.filter((message) => message.ruleId === "continuity/no-direct-write"))
      .toHaveLength(0);
    expect(blocked.messages.filter((message) => message.ruleId === "continuity/no-direct-write"))
      .toHaveLength(1);
  });

  it("applies to JavaScript and rejects dynamic raw SQL", async () => {
    const [result] = await eslint.lintText(
      `await prisma.$executeRawUnsafe(statement); await prisma["artifact"].delete({ where: { id: "a" } });`,
      { filePath: "services/ingest-service/src/rogue.js" });
    expect(result.messages.filter((message) => message.ruleId === "continuity/no-direct-write"))
      .toHaveLength(2);
  });

  it("fails closed when raw SQL is assembled outside the writer", async () => {
    const [result] = await eslint.lintText(
      `const sql = Prisma.sql\`UPDATE facts SET key = 'x'\`; await prisma.$executeRaw(sql);`,
      { filePath: "services/ingest-service/src/rogue.ts" });
    expect(result.messages.filter((message) => message.ruleId === "continuity/no-direct-write"))
      .toHaveLength(1);
  });
});
