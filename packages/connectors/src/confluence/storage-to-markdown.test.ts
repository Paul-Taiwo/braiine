import { describe, expect, it } from "vitest";
import { storageToMarkdown } from "./storage-to-markdown.js";

describe("storageToMarkdown", () => {
  it("converts pathological unclosed tags in linear time", () => {
    const hostile = [
      `<ri:page${" ".repeat(50_000)}x<ac:image${" ".repeat(50_000)}x`,
      "<ri:a ".repeat(50_000),
      "<ac:x ".repeat(50_000),
      `<ri:${"a".repeat(100_000)}`,
      "<![CDATA[".repeat(50_000),
      "<ac:plain-text-body><![CDATA[".repeat(20_000),
      "<p><![CDATA[x]]></p>".repeat(20_000),
      "<p><ri:page ri:content-title=\"a\" /></p>".repeat(20_000)
    ];
    for (const input of hostile) {
      const started = performance.now();
      storageToMarkdown(input);
      expect(performance.now() - started).toBeLessThan(1_000);
    }
  });

  it("renders headings, emphasis, lists and links", () => {
    const md = storageToMarkdown(
      '<h2>Plan</h2><p>Ship <strong>now</strong> via <a href="https://x.co">x</a>.</p><ul><li><p>one</p></li><li><p>two</p></li></ul>'
    );
    expect(md).toMatch(/^## Plan\n\nShip \*\*now\*\* via \[x\]\(https:\/\/x\.co\)\.\n\n- {3}one\n\s*\n?- {3}two$/);
  });

  it("turns a code macro into a fenced block, keeping whitespace and the language", () => {
    const md = storageToMarkdown(
      '<p>Run:</p><ac:structured-macro ac:name="code" ac:schema-version="1" ac:macro-id="m1">' +
        '<ac:parameter ac:name="language">typescript</ac:parameter>' +
        "<ac:plain-text-body><![CDATA[if (a < b && c) {\n  run();\n}]]></ac:plain-text-body>" +
        "</ac:structured-macro><p>Done</p>"
    );
    expect(md).toBe("Run:\n\n```typescript\nif (a < b && c) {\n  run();\n}\n```\n\nDone");
  });

  it("fences a code macro without a language", () => {
    const md = storageToMarkdown(
      '<ac:structured-macro ac:name="code"><ac:plain-text-body><![CDATA[ls -la]]></ac:plain-text-body></ac:structured-macro>'
    );
    expect(md).toBe("```\nls -la\n```");
  });

  it.each(["info", "note", "warning", "tip"])("turns a %s panel into a blockquote", (name) => {
    const md = storageToMarkdown(
      `<ac:structured-macro ac:name="${name}"><ac:parameter ac:name="title">Heads up</ac:parameter>` +
        "<ac:rich-text-body><p>First line.</p><p>Second line.</p></ac:rich-text-body></ac:structured-macro>"
    );
    expect(md).toBe("> **Heads up**\n> \n> First line.\n> \n> Second line.");
  });

  it("renders a panel without a title", () => {
    const md = storageToMarkdown(
      '<ac:structured-macro ac:name="note"><ac:rich-text-body><p>Careful.</p></ac:rich-text-body></ac:structured-macro>'
    );
    expect(md).toBe("> Careful.");
  });

  it("turns page links, attachments and user mentions into readable text", () => {
    const md = storageToMarkdown(
      '<p>See <ac:link><ri:page ri:content-title="Runbook" ri:space-key="ENG" /></ac:link>, ' +
        '<ac:link><ri:page ri:content-title="Ignored" /><ac:plain-text-link-body><![CDATA[the guide]]></ac:plain-text-link-body></ac:link>, ' +
        '<ac:link><ri:attachment ri:filename="diagram.png" /></ac:link> and ask ' +
        '<ac:link><ri:user ri:account-id="5b10ac8d82e05b22cc7d4ef5" /></ac:link>.</p>'
    );
    expect(md).toBe("See Runbook, the guide, diagram.png and ask @5b10ac8d82e05b22cc7d4ef5.");
  });

  it("renders tables as markdown tables", () => {
    const md = storageToMarkdown(
      "<table><tbody><tr><th><p>Name</p></th><th><p>Role</p></th></tr>" +
        "<tr><td><p>Ada</p></td><td><p>Eng | Lead</p></td></tr></tbody></table>"
    );
    expect(md).toBe("| Name | Role |\n| --- | --- |\n| Ada | Eng \\| Lead |");
  });

  it("renders task lists as checkboxes", () => {
    const md = storageToMarkdown(
      "<ac:task-list>" +
        "<ac:task><ac:task-id>1</ac:task-id><ac:task-status>complete</ac:task-status><ac:task-body>Write tests</ac:task-body></ac:task>" +
        "<ac:task><ac:task-id>2</ac:task-id><ac:task-status>incomplete</ac:task-status><ac:task-body>Ship</ac:task-body></ac:task>" +
        "</ac:task-list>"
    );
    expect(md).toBe("- [x] Write tests\n- [ ] Ship");
  });

  it("keeps the text of unknown macros and drops their markup", () => {
    const md = storageToMarkdown(
      '<p>Before</p><ac:structured-macro ac:name="expand"><ac:parameter ac:name="title">More</ac:parameter>' +
        "<ac:rich-text-body><p>Hidden detail</p></ac:rich-text-body></ac:structured-macro>" +
        '<ac:structured-macro ac:name="toc"><ac:parameter ac:name="maxLevel">3</ac:parameter></ac:structured-macro>' +
        '<p>After <ac:emoticon ac:name="smile" /> text</p>'
    );
    expect(md).toBe("Before\n\nHidden detail\n\nAfter text");
    expect(md).not.toMatch(/ac:|maxLevel|expand/);
  });
});
