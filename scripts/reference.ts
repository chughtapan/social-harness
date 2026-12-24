/**
 * @file Generate the Reference pages from the declarations in `src/` that carry
 * a `@category` tag. The tag names the section that shows the declaration.
 *
 * With `--check`, write nothing and fail if a page is out of date.
 */
import { Order } from "effect";
import assert from "node:assert/strict";
import { globSync, readFileSync, writeFileSync } from "node:fs";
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
  const stale: string[] = [];
  for (const [title, names] of Object.entries(pages)) {
    const path = `docs/reference/${title.toLowerCase().replaceAll(" ", "-")}.md`;
    const text = pageOf(title, names, sections);
    if (readFileSync(path, "utf8") === text) {
      continue;
    }
    stale.push(path);
    if (!isCheck) {
      writeFileSync(path, text);
    }
  }
  const shown = new Set(Object.values(pages).flat());
  assert.deepEqual(
    [...sections.keys()].filter((name) => !shown.has(name)),
    [],
    "No page shows these categories.",
  );
  assert(
    !isCheck || stale.length === 0,
    `Run pnpm docs:reference to update ${stale.join(", ")}.`,
  );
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
        const shown = `${commentOf(node, source)}${declarationOf(node, source)}`;
        sections.set(name, [...(sections.get(name) ?? []), shown]);
      }
    }
  }
  return sections;
}

/** The declaration's comment without its `@category` tag, or nothing if the tag is all it holds. */
function commentOf(node: ts.Statement, source: ts.SourceFile) {
  const lines = (
    ts.getJSDocCommentsAndTags(node).find(ts.isJSDoc)?.getText(source) ?? ""
  )
    .replace(/^\/\*\*|\*\/$/gu, "")
    .split("\n")
    .map((line) => line.replace(/^\s*\* ?/u, "").trim())
    .filter((line) => !line.startsWith("@category"))
    .join("\n")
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
  assert(
    node.body && node.type,
    "A documented function states what it returns.",
  );
  const signature = source.text.slice(node.getStart(source), node.type.end);
  return `${signature.replace(/^(?:export )?/u, "declare ")};`;
}

main();
