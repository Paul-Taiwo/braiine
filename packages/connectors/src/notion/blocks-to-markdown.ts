export interface NotionRichText {
  plain_text: string;
  href: string | null;
  annotations: { bold: boolean; italic: boolean; code: boolean; strikethrough: boolean };
}

export function richTextToMarkdown(parts: NotionRichText[]): string {
  return parts
    .map((p) => {
      let text = p.plain_text;
      if (p.annotations.code) text = `\`${text}\``;
      if (p.annotations.bold) text = `**${text}**`;
      if (p.annotations.italic) text = `*${text}*`;
      if (p.annotations.strikethrough) text = `~~${text}~~`;
      if (p.href) text = `[${text}](${p.href})`;
      return text;
    })
    .join("");
}

export interface NotionBlock {
  type: string;
  [key: string]: unknown;
  __rows?: NotionBlock[]; // table rows attached by the tree walker
}

function rich(block: NotionBlock): string {
  const payload = block[block.type] as { rich_text?: NotionRichText[] } | undefined;
  return richTextToMarkdown(payload?.rich_text ?? []);
}

export function blocksToMarkdown(blocks: NotionBlock[]): string {
  const lines: string[] = [];
  let numberedIndex = 0;

  for (const block of blocks) {
    if (block.type !== "numbered_list_item") numberedIndex = 0;
    switch (block.type) {
      case "heading_1":
        lines.push(`# ${rich(block)}`);
        break;
      case "heading_2":
        lines.push(`## ${rich(block)}`);
        break;
      case "heading_3":
        lines.push(`### ${rich(block)}`);
        break;
      case "paragraph":
        lines.push(rich(block));
        break;
      case "bulleted_list_item":
        lines.push(`- ${rich(block)}`);
        break;
      case "numbered_list_item":
        numberedIndex += 1;
        lines.push(`${numberedIndex}. ${rich(block)}`);
        break;
      case "to_do": {
        const checked = (block.to_do as { checked?: boolean })?.checked ? "x" : " ";
        lines.push(`- [${checked}] ${rich(block)}`);
        break;
      }
      case "toggle":
        lines.push(rich(block)); // flattened
        break;
      case "code": {
        const lang = (block.code as { language?: string })?.language ?? "";
        lines.push(`\`\`\`${lang}\n${rich(block)}\n\`\`\``);
        break;
      }
      case "quote":
        lines.push(`> ${rich(block)}`);
        break;
      case "callout":
        lines.push(`> ${rich(block)}`);
        break;
      case "divider":
        lines.push("---");
        break;
      case "bookmark": {
        const url = (block.bookmark as { url?: string })?.url;
        if (url) lines.push(`[${url}](${url})`);
        break;
      }
      case "table": {
        const rows = block.__rows ?? [];
        rows.forEach((row, i) => {
          const cells = ((row.table_row as { cells?: NotionRichText[][] })?.cells ?? []).map((c) =>
            richTextToMarkdown(c)
          );
          lines.push(`| ${cells.join(" | ")} |`);
          if (i === 0) lines.push(`| ${cells.map(() => "---").join(" | ")} |`);
        });
        break;
      }
      default:
        break; // unsupported types skipped
    }
  }
  return lines.filter((l) => l.length > 0).join("\n\n");
}
