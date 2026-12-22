import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const dbPrisma = join(root, "..", "db", "prisma");
const outPrisma = join(root, "prisma");

await build({
  entryPoints: [join(root, "src", "cli.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  outfile: join(root, "dist", "cli.cjs"),
  banner: { js: "#!/usr/bin/env node" },
  alias: { "@prisma/client": join(root, "src", "prisma-shim.cjs") },
});

rmSync(outPrisma, { recursive: true, force: true });
mkdirSync(outPrisma, { recursive: true });
cpSync(join(dbPrisma, "schema.prisma"), join(outPrisma, "schema.prisma"));
cpSync(join(dbPrisma, "migrations"), join(outPrisma, "migrations"), { recursive: true });
