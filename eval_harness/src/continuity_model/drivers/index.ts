import type { ContinuityModel, Op } from "../model.js";
import { connectorSync } from "./connector.js";
import { ingestHttpWrite } from "./ingest-http.js";
import { mcpCapture, mcpExtract, mcpWrite } from "./mcp.js";
import { memoryEventWrite } from "./memory-event.js";
import { queueProjectionWrite } from "./queue-projection.js";
import { uploadExtract } from "./upload.js";
import { webAction, webWrite } from "./web.js";
import type { DriverResult, Fixture, WriteOp } from "./fixture.js";
import { advanceHarnessClock } from "./harness-clock.js";

function write(fixture: Fixture, model: ContinuityModel, op: WriteOp): Promise<DriverResult> {
  const current = model.records.get(op.record.id);
  const existing = current && current.lifecycle !== "deleted" ? current : null;
  switch (op.entry) {
    case "mcp": return mcpWrite(fixture, op);
    case "ingestHttp": return ingestHttpWrite(fixture, op);
    case "memoryEvent": return memoryEventWrite(fixture, op, existing !== null);
    case "queueProjection": return queueProjectionWrite(fixture, op, existing !== null);
    case "web": return webWrite(fixture, op, existing);
    case "upload": return Promise.resolve({ outcome: "unsupported", note: "uploads only write extracted claims" });
  }
}

export async function execute(fixture: Fixture, model: ContinuityModel, op: Op): Promise<DriverResult> {
  switch (op.type) {
    case "write":
      return write(fixture, model, op);
    case "extract":
      return op.entry === "mcp" ? mcpExtract(fixture, op) : uploadExtract(fixture, op);
    case "lifecycle":
    case "transfer":
    case "duplicate":
      return webAction(fixture, model, op);
    case "capture":
      return mcpCapture(fixture, op);
    case "sync":
      return connectorSync(fixture, op);
    case "advanceClock":
      advanceHarnessClock(op.ms);
      return { outcome: "ok", note: null };
  }
}
