/**
 * @file Generate the Reference pages from the declarations in `src/` that carry
 * a `@category` tag. The tag names the section that shows the declaration.
 *
 * With `--check`, write nothing and fail if a page is out of date.
 */
import { Order } from "effect";
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync, writeFileSync } from "node:fs";
import ts from "typescript";

/** Each page's sections, in order. */
const pages = {
  Messages: ["Agent identity", "Messages"],
  Conversations: ["Conversation events", "Conversation operations"],
  Norms: ["Norm definition", "Preconditions", "Effects", "Instances"],
  Firewall: ["Firewall rules", "Firewall events"],
  Monitoring: ["Alert event", "Observations", "Features and signatures"],
  "Decision provider": ["Questions and answers"],
  Storage: ["Event store"],
};

function main() {
  const isCheck = process.argv.includes("--check");
  const sections = readSections();
  const stale = new Map<string, string>();
  for (const [title, names] of Object.entries(pages)) {
    const path = `docs/reference/${title.toLowerCase().replaceAll(" ", "-")}.md`;
    const text = pageOf(title, names, sections);
    if (!existsSync(path) || readFileSync(path, "utf8") !== text) {
      stale.set(path, text);
    }
  }
  const shown = new Set(Object.values(pages).flat());
  assert.deepEqual(
    [...sections.keys()].filter((name) => !shown.has(name)),
    [],
    "No page shows these categories.",
  );
  assert(
    !isCheck || stale.size === 0,
    `Run pnpm docs:reference to update ${[...stale.keys()].join(", ")}.`,
  );
  for (const [path, text] of stale) {
    writeFileSync(path, text);
  }
}

function pageOf(
  title: string,
  names: readonly string[],
  sections: ReadonlyMap<string, readonly string[]>,
) {
  const parts = names.map((name) => {
    const declarations = sections.get(name);
    assert(declarations, `No declaration has the category ${name}.`);
    return `## ${name}\n\n\`\`\`typescript\n${declarations.join("\n\n")}\n\`\`\`\n`;
  });
  return [`---\ntitle: ${title}\n---\n`, ...parts].join("\n");
}

/** The tagged declarations of each category, in file and source order. */
function readSections() {
  const sections = new Map<string, string[]>();
  for (const path of globSync("src/**/*.ts").sort(Order.string)) {
    const source = ts.createSourceFile(
      path,
      readFileSync(path, "utf8"),
      ts.ScriptTarget.ESNext,
      true,
    );
    for (const node of source.statements) {
      const tag = ts
        .getJSDocTags(node)
        .find(({ tagName }) => tagName.text === "category");
      if (tag !== undefined) {
        const name = ts.getTextOfJSDocComment(tag.comment)?.trim() ?? "";
        const shown = `${commentOf(node)}${declarationOf(node, source)}`;
        const section = sections.get(name) ?? [];
        section.push(shown);
        sections.set(name, section);
      }
    }
  }
  return sections;
}

/** The declaration's comment without its `@category` tag, or nothing if the tag is all it holds. */
function commentOf(node: ts.Statement) {
  const doc = ts.getJSDocCommentsAndTags(node).find(ts.isJSDoc);
  const lines = (ts.getTextOfJSDocComment(doc?.comment) ?? "")
    .trim()
    .split("\n");
  if (lines.length > 1) {
    const body = lines.map((line) => ` * ${line}`.trimEnd());
    return ["/**", ...body, " */\n"].join("\n");
  }
  return lines[0] === "" ? "" : `/** ${lines[0]} */\n`;
}

/** The declaration as written, and only the signature of a function. */
function declarationOf(node: ts.Statement, source: ts.SourceFile) {
  if (!ts.isFunctionDeclaration(node)) {
    return node.getText(source).replace(/^export /u, "");
  }
  assert(node.type, "A documented function states what it returns.");
  const signature = source.text.slice(node.getStart(source), node.type.end);
  return `declare ${signature.replace(/^export /u, "")};`;
}

main();
