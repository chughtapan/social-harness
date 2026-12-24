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
  Identity: ["Agent identity"],
  Messages: ["Messages"],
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
    const path = `docs/reference/${slug(title)}.mdx`;
    const parts = names.map((name) => {
      const declarations = sections.get(name);
      assert(declarations, `No declaration has the category ${name}.`);
      const headings = name === title ? [] : [`## ${name}`];
      const level = name === title ? "##" : "###";
      return [
        ...headings,
        ...declarations.map((text) => `${level} ${text}`),
      ].join("\n\n");
    });
    const text = [`---\ntitle: ${title}\n---`, ...parts].join("\n\n") + "\n";
    if (!existsSync(path) || readFileSync(path, "utf8") !== text) {
      stale.set(path, text);
    }
  }
  assert(
    !isCheck || stale.size === 0,
    `Run pnpm docs:reference to update ${[...stale.keys()].join(", ")}.`,
  );
  for (const [path, text] of stale) {
    writeFileSync(path, text);
  }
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

  const pageByCategory = new Map(
    Object.entries(pages).flatMap(([title, categories]) =>
      categories.map((category) => [category, slug(title)] as const),
    ),
  );
  const links = new Map<ts.Symbol, string>();
  for (const { node, name } of tagged) {
    const page = pageByCategory.get(name);
    assert(page, `No page shows the category ${name}.`);
    assert(ts.isDeclarationStatement(node) && node.name);
    const symbol = checker.getSymbolAtLocation(node.name);
    assert(symbol);
    links.set(symbol, `/reference/${page}#${slug(node.name.getText())}`);
  }

  const sections = new Map<string, string[]>();
  for (const { node, name } of tagged) {
    // Two modules can declare the same name, so resolve it in the module that uses it.
    const link = (typeName: string) => {
      const symbol = checker.resolveName(
        typeName,
        node,
        ts.SymbolFlags.Type,
        true,
      );
      if (!symbol) {
        return undefined;
      }
      return links.get(
        symbol.flags & ts.SymbolFlags.Alias
          ? checker.getAliasedSymbol(symbol)
          : symbol,
      );
    };
    const section = sections.get(name) ?? [];
    section.push(
      renderDeclaration(
        declarationOf(node, checker, names),
        link,
        commentOf(node)?.text,
      ),
    );
    sections.set(name, section);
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
      `  readonly ${member.name}${member.flags & ts.SymbolFlags.Optional ? "?" : ""}: ${named(checker.getTypeOfSymbol(member))};`,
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

/** Link type references and documented fields in the public signature, including expanded schemas. */
function renderDeclaration(
  source: string,
  link: (name: string) => string | undefined,
  summary?: string,
) {
  const [node] = ts.createSourceFile(
    "signature.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  ).statements;
  assert(node && ts.isDeclarationStatement(node) && node.name);
  const name = node.name.getText();
  const keyword = source.slice(0, node.name.getStart()).trim();
  const notes: string[] = [];
  let signature = `<span className="reference-keyword">${keyword}</span> <span className="reference-name">${name}</span>`;
  let position = node.name.end;
  const emit = (start: number, next: number, replacement: string) => {
    signature += code(source.slice(position, start)) + replacement;
    position = next;
  };
  const visit = (child: ts.Node) => {
    if (ts.isPropertySignature(child) || ts.isMethodSignature(child)) {
      const doc = commentOf(child);
      if (doc) {
        const field = child.name.getText();
        const anchor = slug(`${name}-${field}`);
        const label = `[${code(field)}](#${anchor})`;
        notes.push(
          `<div className="reference-member" id="${anchor}">\n\n${code(field)}\n\n${doc.text}\n\n</div>`,
        );
        emit(child.getFullStart(), doc.end, "");
        emit(child.name.getStart(), child.name.end, label);
      }
    }
    if (
      ts.isIdentifier(child) &&
      (ts.isTypeReferenceNode(child.parent) ||
        ts.isExpressionWithTypeArguments(child.parent))
    ) {
      const href = link(child.text);
      if (href) {
        emit(child.getStart(), child.end, `[${code(child.text)}](${href})`);
      }
    }
    child.forEachChild(visit);
  };
  node.forEachChild(visit);
  signature += code(source.slice(position));
  return [
    code(name),
    `<pre className="reference-signature">\n${signature}\n</pre>`,
    summary,
    ...notes,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Preserve indentation and punctuation inside Markdown links, including TypeScript generics. */
function code(text: string) {
  return text.replace(/[^\n]+/gu, (line) => {
    let fence = "`";
    while (line.includes(fence)) {
      fence += "`";
    }
    // Markdown trims one space from each end unless the span is all spaces.
    const outerSpaces = line.startsWith(" ") && line.endsWith(" ");
    const pad = line.trim() && (fence.length > 1 || outerSpaces) ? " " : "";
    return fence + pad + line + pad + fence;
  });
}

function commentOf(node: ts.Node) {
  const doc = ts.getJSDocCommentsAndTags(node).find(ts.isJSDoc);
  const text = ts.getTextOfJSDocComment(doc?.comment)?.trim();
  return doc && text ? { text, end: doc.end } : undefined;
}

/** Mintlify derives the anchor from the lowercased heading. */
function slug(name: string) {
  return name.toLowerCase().replaceAll(" ", "-");
}

main();
