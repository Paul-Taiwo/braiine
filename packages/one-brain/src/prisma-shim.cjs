const path = require("node:path");

const runtime = process.env.ONE_BRAIN_PRISMA_RUNTIME;

try {
  module.exports = require(path.join(runtime, "node_modules", "@prisma", "client"));
} catch (error) {
  throw new Error("The database client is not installed. Run: one-brain setup", { cause: error });
}
