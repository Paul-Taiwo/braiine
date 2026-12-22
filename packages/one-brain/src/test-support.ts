import { spawnSync } from "node:child_process";
import { createServer, request, type Server } from "node:http";
import { text } from "node:stream/consumers";
import { paths } from "./home.js";

type SocketAnswer = { status: number; body: string };

export type SocketRequest = { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal };

export async function listenAsServer(pid: number): Promise<Server> {
  const server = createServer((incoming, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(incoming.url === "/pid" ? { pid } : { ok: true, name: "one-brain-mcp" }));
  });
  await new Promise<void>((resolve) => server.listen(paths.serverSocket(), resolve));
  return server;
}

export function leaveStaleSocket(): void {
  const script = `require("node:net").createServer().listen(${JSON.stringify(paths.serverSocket())}, () => process.kill(process.pid, "SIGKILL"));`;
  spawnSync(process.execPath, ["-e", script], { stdio: "ignore" });
}

export function askSocket(socketPath: string, path: string, options: SocketRequest = {}): Promise<SocketAnswer> {
  return new Promise((resolve, reject) => {
    const outgoing = request({ socketPath, path, method: options.method ?? "GET", headers: options.headers, signal: options.signal }, (response) => {
      text(response).then((body) => resolve({ status: response.statusCode ?? 0, body }), reject);
    });
    outgoing.once("error", reject);
    outgoing.end(options.body);
  });
}
