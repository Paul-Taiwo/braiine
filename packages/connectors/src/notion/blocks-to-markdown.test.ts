import { describe, expect, it } from "vitest";
import { blocksToMarkdown, richTextToMarkdown, type NotionRichText } from "./blocks-to-markdown.js";

const rt = (
  text: string,
  ann: Partial<{ bold: boolean; italic: boolean; code: boolean; strikethrough: boolean }> = {},
  href: string | null = null
): NotionRichText => ({
  plain_text: text,
  href,
  annotations: { bold: false, italic: false, code: false, strikethrough: false, ...ann }
});

describe("richTextToMarkdown", () => {
  it("renders annotations and links", () => {
    expect(
      richTextToMarkdown([rt("plain"), rt("bold", { bold: true }), rt("code", { code: true }), rt("link", {}, "https://x.co")])
    ).toBe("plain**bold**`code`[link](https://x.co)");
  });
});

describe("blocksToMarkdown", () => {
  it("renders headings, lists, todos, code, quote, divider, table; skips unsupported", () => {
    const blocks = [
      { type: "heading_1", heading_1: { rich_text: [rt("Title")] } },
      { type: "paragraph", paragraph: { rich_text: [rt("Hello")] } },
      { type: "bulleted_list_item", bulleted_list_item: { rich_text: [rt("item a")] } },
      { type: "numbered_list_item", numbered_list_item: { rich_text: [rt("item 1")] } },
      { type: "numbered_list_item", numbered_list_item: { rich_text: [rt("item 2")] } },
      { type: "to_do", to_do: { rich_text: [rt("done thing")], checked: true } },
      { type: "code", code: { rich_text: [rt("const x = 1;")], language: "typescript" } },
      { type: "quote", quote: { rich_text: [rt("wisdom")] } },
      { type: "divider", divider: {} },
      {
        type: "table",
        table: {},
        __rows: [
          { type: "table_row", table_row: { cells: [[rt("h1")], [rt("h2")]] } },
          { type: "table_row", table_row: { cells: [[rt("a")], [rt("b")]] } }
        ]
      },
      { type: "unsupported_widget", unsupported_widget: {} }
    ];
    const md = blocksToMarkdown(blocks as never);
    expect(md).toContain("# Title");
    expect(md).toContain("- item a");
    expect(md).toContain("1. item 1");
    expect(md).toContain("2. item 2");
    expect(md).toContain("- [x] done thing");
    expect(md).toContain("```typescript\nconst x = 1;\n```");
    expect(md).toContain("> wisdom");
    expect(md).toContain("---");
    expect(md).toContain("| h1 | h2 |");
    expect(md).toContain("| a | b |");
    expect(md).not.toContain("unsupported_widget");
  });

  it("numbered list restarts after an interruption", () => {
    const blocks = [
      { type: "numbered_list_item", numbered_list_item: { rich_text: [rt("one")] } },
      { type: "paragraph", paragraph: { rich_text: [rt("break")] } },
      { type: "numbered_list_item", numbered_list_item: { rich_text: [rt("fresh")] } }
    ];
    const md = blocksToMarkdown(blocks as never);
    expect(md).toContain("1. one");
    expect(md).toContain("1. fresh");
    expect(md).not.toContain("2. fresh");
  });
});
