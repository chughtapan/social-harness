/**
 * @file Generate the Reference pages from the declarations in `src/` that carry
 * a `@category` tag. The tag names the section that shows the declaration.
 *
 * With `--check`, write nothing and fail if a page is out of date.
 */
import { Order } from "effect";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
  const project = ts.getParsedCommandLineOfConfigFile(
    "tsconfig.json",
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: ({ messageText }) =>
        assert.fail(ts.flattenDiagnosticMessageText(messageText, "\n")),
    },
  );
  assert(project);
  const { fileNames, options } = project;
  const program = ts.createProgram(fileNames, options);
  const checker = program.getTypeChecker();
  const tagged = fileNames.toSorted(Order.string).flatMap((path) =>
    (program.getSourceFile(path)?.statements ?? []).flatMap((node) => {
      const tag = ts
        .getJSDocTags(node)
        .find(({ tagName }) => tagName.text === "category");
      return tag === undefined
        ? []
        : [{ node, name: ts.getTextOfJSDocComment(tag.comment)?.trim() ?? "" }];
    }),
  );
  const names = schemaNames(
    tagged.map(({ node }) => node),
    checker,
  );
  const sections = new Map<string, string[]>();
  for (const { node, name } of tagged) {
    const shown = `${commentOf(node)}${declarationOf(node, checker, names)}`;
    sections.set(name, [...(sections.get(name) ?? []), shown]);
  }
  return sections;
}

/** The name of each type that a schema declares, by the text TypeScript prints for the type. */
function schemaNames(nodes: readonly ts.Statement[], checker: ts.TypeChecker) {
  return nodes
    .filter(isSchemaType)
    .map(
      (node) =>
        [
          printed(checker.getTypeAtLocation(node), checker),
          node.name.text,
        ] as const,
    )
    .sort(([a], [b]) => b.length - a.length);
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

/** The declaration as written, except for the type of a schema and the body of a function. */
function declarationOf(
  node: ts.Statement,
  checker: ts.TypeChecker,
  names: ReturnType<typeof schemaNames>,
) {
  if (isSchemaType(node)) {
    return schemaType(node, checker, names);
  }
  if (!ts.isFunctionDeclaration(node)) {
    return node.getText().replace(/^export /u, "");
  }
  assert(node.type, "A documented function states what it returns.");
  const signature = node
    .getSourceFile()
    .text.slice(node.getStart(), node.type.end);
  return `declare ${signature.replace(/^export /u, "")};`;
}

/** The type a schema declares, written with the names of the other types that schemas declare. */
function schemaType(
  node: ts.TypeAliasDeclaration,
  checker: ts.TypeChecker,
  names: ReturnType<typeof schemaNames>,
) {
  const type = checker.getTypeAtLocation(node);
  const own = node.name.text;
  const others = names.filter(([, name]) => name !== own);
  const named = (part: ts.Type) =>
    others.reduce(
      (text, [expanded, name]) => text.replaceAll(expanded, name),
      printed(part, checker),
    );
  if (type.isUnion() || type.isIntersection()) {
    return `type ${own} = ${named(type)};`;
  }
  const members = checker.getPropertiesOfType(type).flatMap((member) => {
    const comment = ts.displayPartsToString(
      member.getDocumentationComment(checker),
    );
    return [
      ...(comment === "" ? [] : [`  /** ${comment} */`]),
      `  readonly ${member.name}: ${named(checker.getTypeOfSymbol(member))};`,
    ];
  });
  return [`interface ${own} {`, ...members, "}"].join("\n");
}

/** Whether the declaration is the type of a schema, as in `type Message = typeof Message.Type`. */
function isSchemaType(node: ts.Statement): node is ts.TypeAliasDeclaration {
  return (
    ts.isTypeAliasDeclaration(node) &&
    ts.isTypeQueryNode(node.type) &&
    node.type.exprName.getText().endsWith(".Type")
  );
}

function printed(type: ts.Type, checker: ts.TypeChecker) {
  return checker
    .typeToString(
      type,
      undefined,
      ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.InTypeAlias,
    )
    .replaceAll('import("effect/Brand").', "");
}

main();
