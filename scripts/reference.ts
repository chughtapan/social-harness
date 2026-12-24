/**
 * @file Refresh the JSDoc in the Reference pages from the owning TypeScript symbols.
 * The pages choose which members to document and how to present their signatures.
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import ts from "typescript";

const pages = {
  messages: ["messages"],
  conversations: ["events", "server"],
  norms: ["norms", "norms/message-type"],
  firewall: ["firewall", "events"],
  monitoring: ["monitoring/index", "norms"],
  "decision-provider": ["decision-provider"],
  storage: ["database"],
};

function main() {
  const sources = new Set(Object.values(pages).flat());
  const program = ts.createProgram(
    Array.from(sources, (module) => `src/${module}.ts`),
    {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.NodeNext,
      skipLibCheck: true,
    },
  );
  const checker = program.getTypeChecker();
  const changes = new Map<string, string>();
  let total = 0;
  for (const [name, modules] of Object.entries(pages)) {
    const comments = new Map<string, string | null>();
    for (const module of modules) {
      const source = program.getSourceFile(`src/${module}.ts`);
      assert(source, `No source for ${module}`);
      collect(source, checker, comments);
    }
    const path = `docs/reference/${name}.md`;
    const before = readFileSync(path, "utf8");
    let resolved = 0;
    const after = before.replace(
      /^(```(?:typescript|ts)\r?\n)([\s\S]*?)^```/gmu,
      (...[, fence, code]: [string, string, string]) => {
        const { text, count } = refresh(path, code, comments);
        resolved += count;
        return fence + text + "```";
      },
    );
    assert.equal(
      resolved,
      before.match(/^[ \t]*\/\*\*/gmu)?.length ?? 0,
      `Unresolved comment in ${path}`,
    );
    total += resolved;
    if (before !== after) {
      changes.set(path, after);
    }
  }
  for (const [path, text] of changes) {
    writeFileSync(path, text);
  }
  console.log(
    `Resolved ${total} JSDoc comments across ${Object.keys(pages).length} pages. Updated ${changes.size} files.`,
  );
}

/** Include inherited members and functions defined inside a service factory. */
function collect(
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  comments: Map<string, string | null>,
) {
  function add(key: string, symbol?: ts.Symbol) {
    const value = ts.displayPartsToString(
      symbol?.getDocumentationComment(checker),
    );
    if (value) {
      const prior = comments.get(key);
      comments.set(key, prior === undefined || prior === value ? value : null);
    }
  }
  function visit(node: ts.Node) {
    const name = declarationName(node);
    if (name) {
      add(name.text, checker.getSymbolAtLocation(name));
    }
    if (ts.isInterfaceDeclaration(node)) {
      for (const property of checker.getTypeAtLocation(node).getProperties()) {
        add(`${node.name.text}.${property.name}`, property);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

function refresh(
  path: string,
  code: string,
  comments: ReadonlyMap<string, string | null>,
) {
  const block = ts.createSourceFile(
    path,
    code,
    ts.ScriptTarget.ESNext,
    true,
    ts.ScriptKind.TS,
  );
  const newline = code.includes("\r\n") ? "\r\n" : "\n";
  let result = "";
  let offset = 0;
  let count = 0;
  function update(node: ts.Node, key: string) {
    const doc = ts.getJSDocCommentsAndTags(node).find(ts.isJSDoc);
    if (!doc) {
      return;
    }
    const text = comments.get(key);
    assert(text, `${path} has no unique JSDoc for ${key}`);
    const start = doc.getStart(block);
    const indent = " ".repeat(
      block.getLineAndCharacterOfPosition(start).character,
    );
    const lines = text.split("\n");
    const comment =
      lines.length === 1
        ? `/** ${text} */`
        : ["/**", ...lines.map((line) => ` * ${line}`.trimEnd()), " */"].join(
            `${newline}${indent}`,
          );
    result += code.slice(offset, start) + comment;
    offset = doc.end;
    count += 1;
  }
  for (const node of block.statements) {
    const name = declarationName(node);
    if (name) {
      update(node, name.text);
    }
    if (ts.isInterfaceDeclaration(node)) {
      node.members.forEach((member) => {
        if (member.name) {
          update(member, `${node.name.text}.${member.name.getText(block)}`);
        }
      });
    }
  }
  return { text: result + code.slice(offset), count };
}

function declarationName(node: ts.Node) {
  if (
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isVariableDeclaration(node)
  ) {
    return node.name && ts.isIdentifier(node.name) ? node.name : undefined;
  }
  return undefined;
}

main();
