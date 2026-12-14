import TurndownService from "turndown";

const PANEL_MACROS = new Set(["info", "note", "warning", "tip", "panel"]);
const DROPPED_TAGS = new Set(["ac:parameter", "ac:task-id", "ac:task-status"]);
const RESOURCE_PLACEHOLDER = "\u200b";

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const CDATA_OPEN = "<![CDATA[";
const CDATA_CLOSE = "]]>";
const CODE_BODY_OPEN = "<ac:plain-text-body>";
const CODE_BODY_CLOSE = "</ac:plain-text-body>";
const TAG_NAME = /^[\w:-]+/;

function escapeCdata(storage: string): string {
  let out = "";
  let i = 0;
  for (;;) {
    const start = storage.indexOf(CDATA_OPEN, i);
    if (start === -1) break;
    const end = storage.indexOf(CDATA_CLOSE, start + CDATA_OPEN.length);
    if (end === -1) break;
    const text = escapeHtml(storage.slice(start + CDATA_OPEN.length, end));
    const before = out + storage.slice(i, start);
    let next = end + CDATA_CLOSE.length;
    const rest = storage.slice(next, next + CODE_BODY_CLOSE.length + 64).trimStart();
    if (before.trimEnd().endsWith(CODE_BODY_OPEN) && rest.startsWith(CODE_BODY_CLOSE)) {
      out = `${before.trimEnd()}<pre>${text}</pre>`;
      while (/\s/.test(storage[next] ?? "")) next += 1;
    } else {
      out = before + text;
    }
    i = next;
  }
  return out + storage.slice(i);
}

function expandSelfClosing(storage: string, prefix: string, filler: string): string {
  let out = "";
  let i = 0;
  for (;;) {
    const start = storage.indexOf(`<${prefix}`, i);
    if (start === -1) break;
    const end = storage.indexOf(">", start);
    if (end === -1) break;
    const tag = storage.slice(start + 1, end - 1);
    const name = TAG_NAME.exec(tag)?.[0] ?? "";
    out += storage[end - 1] === "/" && name.length > prefix.length
      ? `${storage.slice(i, start)}<${tag}>${filler}</${name}>`
      : storage.slice(i, end + 1);
    i = end + 1;
  }
  return out + storage.slice(i);
}

function prepare(storage: string): string {
  return expandSelfClosing(expandSelfClosing(escapeCdata(storage), "ri:", RESOURCE_PLACEHOLDER), "ac:", "");
}

function isElement(node: Node): node is HTMLElement {
  return node.nodeType === 1;
}

function tagName(node: Node): string {
  return node.nodeName.toLowerCase();
}

function children(node: Node): HTMLElement[] {
  return Array.from(node.childNodes).filter(isElement);
}

function child(node: Node, name: string): HTMLElement | undefined {
  return children(node).find((c) => tagName(c) === name);
}

function macroParam(node: Node, name: string): string {
  const param = children(node).find((c) => tagName(c) === "ac:parameter" && c.getAttribute("ac:name") === name);
  return param?.textContent?.trim() ?? "";
}

function isMacro(node: HTMLElement, predicate: (name: string) => boolean): boolean {
  return tagName(node) === "ac:structured-macro" && predicate(node.getAttribute("ac:name") ?? "");
}

function resourceText(el: HTMLElement): string {
  switch (tagName(el)) {
    case "ri:page":
    case "ri:blog-post":
      return el.getAttribute("ri:content-title") ?? "";
    case "ri:attachment":
      return el.getAttribute("ri:filename") ?? "";
    case "ri:user":
      return `@${el.getAttribute("ri:account-id") ?? el.getAttribute("ri:userkey") ?? "user"}`;
    case "ri:url":
      return el.getAttribute("ri:value") ?? "";
    case "ri:space":
      return el.getAttribute("ri:space-key") ?? "";
    default:
      return "";
  }
}

function linkText(node: HTMLElement): string {
  const body = child(node, "ac:plain-text-link-body") ?? child(node, "ac:link-body");
  const bodyText = body?.textContent?.trim();
  if (bodyText) return bodyText;
  const resource = children(node).find((c) => tagName(c).startsWith("ri:"));
  return resource ? resourceText(resource) : "";
}

function quote(markdown: string): string {
  return markdown
    .split("\n")
    .map((line) => (line ? `> ${line}` : "> "))
    .join("\n");
}

function createService(): TurndownService {
  const service = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });

  service.remove((node) => DROPPED_TAGS.has(tagName(node)) || tagName(node).startsWith("ri:"));

  service.addRule("table", {
    filter: "table",
    replacement: (_content, node) => {
      const rows = Array.from(node.querySelectorAll("tr")).map((row) =>
        children(row)
          .filter((cell) => ["td", "th"].includes(tagName(cell)))
          .map((cell) => service.turndown(cell.innerHTML).replace(/\s*\n+\s*/g, " ").replace(/\|/g, "\\|"))
      );
      if (rows.length === 0) return "";
      const width = Math.max(...rows.map((r) => r.length));
      const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ")} |`;
      const [header, ...body] = rows;
      return `\n\n${[line(header), line(Array<string>(width).fill("---")), ...body.map(line)].join("\n")}\n\n`;
    }
  });

  service.addRule("task", {
    filter: (node) => tagName(node) === "ac:task",
    replacement: (content, node) => {
      const done = child(node, "ac:task-status")?.textContent?.trim() === "complete";
      return `- [${done ? "x" : " "}] ${content.trim()}\n`;
    }
  });

  service.addRule("taskList", {
    filter: (node) => tagName(node) === "ac:task-list",
    replacement: (content) => `\n\n${content.trim()}\n\n`
  });

  service.addRule("link", {
    filter: (node) => tagName(node) === "ac:link",
    replacement: (_content, node) => linkText(node)
  });

  service.addRule("macro", {
    filter: (node) => isMacro(node, () => true),
    replacement: (content) => `\n\n${content.trim()}\n\n`
  });

  service.addRule("panelMacro", {
    filter: (node) => isMacro(node, (name) => PANEL_MACROS.has(name)),
    replacement: (content, node) => {
      const title = macroParam(node, "title");
      const body = content.trim();
      return `\n\n${quote(title ? `**${title}**\n\n${body}` : body)}\n\n`;
    }
  });

  service.addRule("codeMacro", {
    filter: (node) => isMacro(node, (name) => name === "code"),
    replacement: (_content, node) => {
      const code = (child(node, "ac:plain-text-body")?.textContent ?? "").replace(/\n$/, "");
      return `\n\n\`\`\`${macroParam(node, "language")}\n${code}\n\`\`\`\n\n`;
    }
  });

  return service;
}

const service = createService();

export function storageToMarkdown(storage: string): string {
  return service.turndown(prepare(storage)).trim();
}
