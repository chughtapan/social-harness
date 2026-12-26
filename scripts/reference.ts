/**
 * @file Generate the Reference pages from the declarations in `src/` that carry
 * a `@category` tag. The tag names the section that shows the declaration. The
 * Reference group of the site's navigation lists the same pages.
 *
 * With `--check`, write nothing and fail if a page or the navigation is out
 * of date.
 *
 * Start at {@link main}; {@link PAGES} above it lists each page's sections.
 */
import { Order } from "effect";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import ts from "typescript";

/** Each page's sections, in order. A slash in a title puts the page in a folder. */
const PAGES = {
  Identity: ["Agent identity"],
  Messages: ["Messages"],
  Conversations: ["Conversation events", "Conversation operations"],
  Norms: ["Norm definition", "Preconditions", "Effects", "Instances"],
  Firewall: ["Firewall rules", "Firewall events"],
  Monitoring: ["Alert event"],
  "Monitoring/Observations": ["Observations"],
  "Monitoring/Signatures": ["Signatures"],
  "Decision provider": ["Questions and answers"],
  Storage: ["Event store"],
  Configuration: [
    "Server variables",
    "Database variables",
    "Norm variables",
    "Monitoring variables",
    "MCP variables",
    "PAP variables",
    "Decision provider variables",
  ],
};

const NAVIGATION_PATH = "docs/docs.json";

const REFERENCE_GROUP = "Reference";

function main() {
  const isCheck = process.argv.includes("--check");
  const sections = readSections();
  const generated = new Map<string, string>();
  for (const [title, categories] of Object.entries(PAGES)) {
    const path = `docs/${pagePath(title)}.mdx`;
    generated.set(path, renderPage(title, categories, sections));
  }
  generated.set(NAVIGATION_PATH, renderNavigation(Object.keys(PAGES)));

  const stale = [...generated].filter(
    ([path, text]) => !existsSync(path) || readFileSync(path, "utf8") !== text,
  );
  const stalePaths = stale.map(([path]) => path).join(", ");
  assert(
    !isCheck || stale.length === 0,
    `Run pnpm docs:reference to update ${stalePaths}.`,
  );
  for (const [path, text] of stale) {
    writeFileSync(path, text);
  }
}

/** The site's configuration, with the Reference group of its navigation listing these pages. */
function renderNavigation(titles: readonly string[]) {
  const pages = referencePages(titles);
  let groupsFound = 0;
  const site: unknown = JSON.parse(
    readFileSync(NAVIGATION_PATH, "utf8"),
    (...[, value]: [string, unknown]) => {
      if (!isReferenceGroup(value)) {
        return value;
      }
      groupsFound += 1;
      return { ...value, pages };
    },
  );
  assert.equal(groupsFound, 1, `${NAVIGATION_PATH} has one Reference group.`);
  return `${JSON.stringify(site, undefined, 2)}\n`;
}

function isReferenceGroup(value: unknown): value is { group: string } {
  const isObject = typeof value === "object" && value !== null;
  return isObject && "group" in value && value.group === REFERENCE_GROUP;
}

/** Each page in order. A page with pages in its folder becomes a group that starts with it. */
function referencePages(titles: readonly string[]) {
  const pages: NavigationEntry[] = [];
  for (const title of titles.filter((each) => !each.includes("/"))) {
    const inFolder = titles.filter((each) => each.startsWith(`${title}/`));
    const paths = [title, ...inFolder].map(pagePath);
    pages.push(
      inFolder.length === 0 ? pagePath(title) : { group: title, pages: paths },
    );
  }
  return pages;
}

/** A page, or a group of pages under one heading. */
type NavigationEntry = string | { group: string; pages: NavigationEntry[] };

/** The page's path in the site, which is also its file's path in `docs/` without the extension. */
function pagePath(title: string) {
  return `reference/${slug(title)}`;
}

function renderPage(
  path: string,
  categories: readonly string[],
  sections: ReadonlyMap<string, readonly string[]>,
) {
  const title = basename(path);
  const blocks = [`---\ntitle: ${title}\n---`];
  for (const category of categories) {
    const declarations = sections.get(category);
    assert(declarations, `No declaration has the category ${category}.`);
    // The page title already names a category of the same name.
    const hasHeading = category !== title;
    if (hasHeading) {
      blocks.push(`## ${category}`);
    }
    const level = hasHeading ? "###" : "##";
    for (const declaration of declarations) {
      blocks.push(`${level} ${declaration}`);
    }
  }
  return blocks.join("\n\n") + "\n";
}

/** The rendered declarations of each category, in file and source order. */
function readSections() {
  const { fileNames, options } = readProject();
  const program = ts.createProgram(fileNames, options);
  const checker = program.getTypeChecker();
  const declarations = taggedDeclarations(program, fileNames);
  const context: ProjectContext = {
    checker,
    schemaNames: findSchemaNames(declarations, checker),
    links: referenceLinks(declarations, checker),
  };

  const sections = new Map<string, string[]>();
  for (const { node, category } of declarations) {
    const source = declarationSource(context, node);
    const findLink: FindLink = (typeName) => linkFrom(context, node, typeName);
    const summary = commentOf(node)?.text;
    const rendered = renderDeclaration(source, findLink, summary);
    const section = sections.get(category) ?? [];
    section.push(rendered);
    sections.set(category, section);
  }
  return sections;
}

/** What rendering any declaration needs to know of the whole project. */
interface ProjectContext {
  readonly checker: ts.TypeChecker;
  /** The types that schemas declare, longest expanded text first. */
  readonly schemaNames: readonly SchemaName[];
  /** The address of each tagged declaration in the Reference. */
  readonly links: ReadonlyMap<ts.Symbol, string>;
}

/** A type that a schema declares. */
interface SchemaName {
  readonly name: string;
  /** The text TypeScript prints for the type. */
  readonly expanded: string;
}

/** The address of a type in the Reference, if a page shows it. */
type FindLink = (typeName: string) => string | undefined;

function readProject() {
  const host: ts.ParseConfigFileHost = {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: ({ messageText }) =>
      assert.fail(ts.flattenDiagnosticMessageText(messageText, "\n")),
  };
  const project = ts.getParsedCommandLineOfConfigFile(
    "tsconfig.json",
    {},
    host,
  );
  assert(project);
  return project;
}

/** The declarations with a `@category` tag, in file and source order. */
function taggedDeclarations(program: ts.Program, fileNames: readonly string[]) {
  const declarations: TaggedDeclaration[] = [];
  for (const path of fileNames.toSorted(Order.string)) {
    const statements = program.getSourceFile(path)?.statements ?? [];
    for (const node of statements) {
      const tags = ts.getJSDocTags(node);
      const tag = tags.find(({ tagName }) => tagName.text === "category");
      if (tag !== undefined) {
        const category = ts.getTextOfJSDocComment(tag.comment)?.trim() ?? "";
        declarations.push({ node, category });
      }
    }
  }
  return declarations;
}

/** A declaration in `src/` that carries a `@category` tag. */
interface TaggedDeclaration {
  readonly node: ts.Statement;
  readonly category: string;
}

/** The types that schemas declare, longest expanded text first. */
function findSchemaNames(
  declarations: readonly TaggedDeclaration[],
  checker: ts.TypeChecker,
) {
  const schemaNames: SchemaName[] = [];
  for (const { node } of declarations) {
    if (isSchemaType(node)) {
      const type = checker.getTypeAtLocation(node);
      const expanded = printType(type, checker);
      schemaNames.push({ name: node.name.text, expanded });
    }
  }
  return schemaNames.sort((a, b) => b.expanded.length - a.expanded.length);
}

/** The address of each tagged declaration in the Reference. */
function referenceLinks(
  declarations: readonly TaggedDeclaration[],
  checker: ts.TypeChecker,
) {
  const pageByCategory = new Map<string, string>();
  for (const [title, categories] of Object.entries(PAGES)) {
    for (const category of categories) {
      pageByCategory.set(category, slug(title));
    }
  }

  const links = new Map<ts.Symbol, string>();
  for (const { node, category } of declarations) {
    const page = pageByCategory.get(category);
    assert(page, `No page shows the category ${category}.`);
    assert(ts.isDeclarationStatement(node) && node.name);
    const symbol = checker.getSymbolAtLocation(node.name);
    assert(symbol);
    const anchor = slug(node.name.getText());
    links.set(symbol, `/reference/${page}#${anchor}`);
  }
  return links;
}

/**
 * The address of a type that a declaration names. Two modules can declare the
 * same name, so it is resolved in the module that uses it. A name that module
 * does not have in scope is linked only if one documented type has it.
 */
function linkFrom(
  { checker, links }: ProjectContext,
  node: ts.Statement,
  typeName: string,
) {
  const symbol = checker.resolveName(typeName, node, ts.SymbolFlags.Type, true);
  if (!symbol) {
    // A schema that spreads another's fields shows types its module never names.
    const sameName = [...links].filter(([{ name }]) => name === typeName);
    return sameName.length === 1 ? sameName[0]?.[1] : undefined;
  }
  const isAlias = (symbol.flags & ts.SymbolFlags.Alias) !== 0;
  const declared = isAlias ? checker.getAliasedSymbol(symbol) : symbol;
  return links.get(declared);
}

/** The declaration as written, except for a schema's type or class and the body of a function. */
function declarationSource(context: ProjectContext, node: ts.Statement) {
  if (isSchemaType(node)) {
    return schemaTypeSource(context, node);
  }
  const schema = schemaClassCall(node);
  if (schema !== undefined) {
    return schemaClassSource(context, schema);
  }
  if (!ts.isFunctionDeclaration(node)) {
    return withoutExport(node.getText());
  }
  assert(node.type, "A documented function states what it returns.");
  const fileText = node.getSourceFile().text;
  const signature = fileText.slice(node.getStart(), node.type.end);
  return `declare ${withoutExport(signature)};`;
}

function withoutExport(source: string) {
  return source.replace(/^export /u, "");
}

/** The type a schema declares, written with the names of the other types that schemas declare. */
function schemaTypeSource(
  { checker, schemaNames }: ProjectContext,
  node: ts.TypeAliasDeclaration,
) {
  const name = node.name.text;
  const type = checker.getTypeAtLocation(node);
  const otherNames = schemaNames.filter((other) => other.name !== name);
  if (type.isUnion() || type.isIntersection()) {
    const text = printWithNames(type, checker, otherNames);
    return `type ${name} = ${text};`;
  }

  const members = checker.getPropertiesOfType(type);
  return interfaceSource(checker, name, members, otherNames);
}

/** An interface of the members, each with its comment. */
function interfaceSource(
  checker: ts.TypeChecker,
  heading: string,
  members: readonly ts.Symbol[],
  names: readonly SchemaName[],
) {
  const lines = [`interface ${heading} {`];
  for (const member of members) {
    const commentParts = member.getDocumentationComment(checker);
    const comment = ts.displayPartsToString(commentParts);
    if (comment !== "") {
      lines.push(`  /** ${comment} */`);
    }
    const isOptional = (member.flags & ts.SymbolFlags.Optional) !== 0;
    const optionalMark = isOptional ? "?" : "";
    const memberType = checker.getTypeOfSymbol(member);
    const memberText = printWithNames(memberType, checker, names);
    lines.push(`  readonly ${member.name}${optionalMark}: ${memberText};`);
  }
  lines.push("}");
  return lines.join("\n");
}

/**
 * The call that makes a schema class from its fields, as in
 * `class Load extends Count.extend&lt;Load>("Load")({ type })`, if the
 * declaration is one.
 */
function schemaClassCall(node: ts.Statement) {
  if (!ts.isClassDeclaration(node) || !node.name) {
    return undefined;
  }
  const call = node.heritageClauses?.[0]?.types[0]?.expression;
  if (!call || !ts.isCallExpression(call)) {
    return undefined;
  }
  const [fields] = call.arguments;
  if (!fields || !ts.isObjectLiteralExpression(fields)) {
    return undefined;
  }
  return { node, name: node.name.text, factory: call.expression, fields };
}

/**
 * A schema class as an interface of the fields it declares itself. It extends
 * the class it was extended from, if any.
 */
function schemaClassSource(
  { checker, schemaNames }: ProjectContext,
  { node, name: className, factory, fields }: SchemaClassCall,
) {
  const instance = checker.getTypeAtLocation(node);
  const maker = ts.isCallExpression(factory) ? factory.expression : factory;
  const isExtended =
    ts.isPropertyAccessExpression(maker) && maker.name.text === "extend";
  const heritage = isExtended ? ` extends ${maker.expression.getText()}` : "";
  const own = fields.properties.map((field) => {
    assert(field.name, "A schema class lists its fields by name.");
    const member = checker.getPropertyOfType(instance, field.name.getText());
    assert(member, `The class has no field ${field.name.getText()}.`);
    return member;
  });
  return interfaceSource(checker, `${className}${heritage}`, own, schemaNames);
}

type SchemaClassCall = NonNullable<ReturnType<typeof schemaClassCall>>;

/**
 * Whether the declaration is the type of a schema, as in
 * `type Message = typeof Message.Type`, or of environment variables, as in
 * `type Variables = Config.Config.Success&lt;typeof environment>`.
 */
function isSchemaType(node: ts.Statement): node is ts.TypeAliasDeclaration {
  if (!ts.isTypeAliasDeclaration(node)) {
    return false;
  }
  const { type } = node;
  if (ts.isTypeQueryNode(type)) {
    return type.exprName.getText().endsWith(".Type");
  }
  return (
    ts.isTypeReferenceNode(type) &&
    type.typeName.getText() === "Config.Config.Success"
  );
}

/** The type's text, with each type that a schema declares replaced by its name. */
function printWithNames(
  type: ts.Type,
  checker: ts.TypeChecker,
  schemaNames: readonly SchemaName[],
) {
  let text = printType(type, checker);
  for (const { name, expanded } of schemaNames) {
    text = text.replaceAll(expanded, name);
  }
  return text;
}

function printType(type: ts.Type, checker: ts.TypeChecker) {
  const flags =
    ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.InTypeAlias;
  const text = checker.typeToString(type, undefined, flags);
  return text.replaceAll('import("effect/Brand").', "");
}

/** Link type references and documented fields in the public signature, including expanded schemas. */
function renderDeclaration(
  source: string,
  findLink: FindLink,
  summary?: string,
) {
  const file = ts.createSourceFile(
    "signature.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const [node] = file.statements;
  assert(node && ts.isDeclarationStatement(node) && node.name);
  const name = node.name.getText();
  const keyword = source.slice(0, node.name.getStart()).trim();

  const rendering: SignatureRendering = {
    declarationName: name,
    source,
    findLink,
    notes: [],
    signature: `<span className="reference-keyword">${keyword}</span> <span className="reference-name">${name}</span>`,
    position: node.name.end,
  };
  node.forEachChild((child) => {
    renderNode(rendering, child);
  });
  replaceSource(rendering, source.length, source.length, "");

  const blocks = [
    code(name),
    `<pre className="reference-signature">\n${rendering.signature}\n</pre>`,
    summary,
    ...rendering.notes,
  ];
  return blocks.filter(Boolean).join("\n\n");
}

/** One declaration on its way from its source to a page. */
interface SignatureRendering {
  readonly declarationName: string;
  readonly source: string;
  readonly findLink: FindLink;
  /** The descriptions of the documented fields so far. */
  readonly notes: string[];
  /** The signature so far, as Markdown. */
  signature: string;
  /** Where the source not yet in the signature starts. */
  position: number;
}

/** Adds the links and notes of a node and of everything in it, in source order. */
function renderNode(rendering: SignatureRendering, node: ts.Node) {
  if (ts.isPropertySignature(node) || ts.isMethodSignature(node)) {
    renderField(rendering, node);
  }
  if (ts.isIdentifier(node)) {
    renderTypeReference(rendering, node);
  }
  node.forEachChild((child) => {
    renderNode(rendering, child);
  });
}

/** Moves a field's comment to a note below the signature, and links the field to it. */
function renderField(
  rendering: SignatureRendering,
  node: ts.PropertySignature | ts.MethodSignature,
) {
  const comment = commentOf(node);
  if (!comment) {
    return;
  }
  const field = code(node.name.getText());
  const anchor = slug(`${rendering.declarationName}-${node.name.getText()}`);
  rendering.notes.push(
    `<div className="reference-member" id="${anchor}">\n\n${field}\n\n${comment.text}\n\n</div>`,
  );
  const link = `[${field}](#${anchor})`;
  replaceSource(rendering, node.getFullStart(), comment.end, "");
  replaceSource(rendering, node.name.getStart(), node.name.end, link);
}

function renderTypeReference(
  rendering: SignatureRendering,
  node: ts.Identifier,
) {
  const isTypeReference =
    ts.isTypeReferenceNode(node.parent) ||
    ts.isExpressionWithTypeArguments(node.parent);
  if (!isTypeReference) {
    return;
  }
  const address = rendering.findLink(node.text);
  if (address) {
    const link = `[${code(node.text)}](${address})`;
    replaceSource(rendering, node.getStart(), node.end, link);
  }
}

/** Adds the source up to `start` to the signature as code, then `replacement` for the source from `start` to `end`. */
function replaceSource(
  rendering: SignatureRendering,
  start: number,
  end: number,
  replacement: string,
) {
  const unchanged = rendering.source.slice(rendering.position, start);
  rendering.signature += code(unchanged) + replacement;
  rendering.position = end;
}

/** Preserve indentation and punctuation inside Markdown links, including TypeScript generics. */
function code(text: string) {
  return text.replace(/[^\n]+/gu, codeSpan);
}

/** One line as a Markdown code span. */
function codeSpan(line: string) {
  let fence = "`";
  while (line.includes(fence)) {
    fence += "`";
  }
  // Markdown trims one space from each end unless the span is all spaces.
  const isBlank = line.trim() === "";
  const hasBackticks = fence.length > 1;
  const hasOuterSpaces = line.startsWith(" ") && line.endsWith(" ");
  const needsPadding = !isBlank && (hasBackticks || hasOuterSpaces);
  const padding = needsPadding ? " " : "";
  return fence + padding + line + padding + fence;
}

/** The text of a node's documentation comment, and where the comment ends. */
function commentOf(node: ts.Node) {
  const comment = ts.getJSDocCommentsAndTags(node).find(ts.isJSDoc);
  const text = ts.getTextOfJSDocComment(comment?.comment)?.trim();
  if (!comment || !text) {
    return undefined;
  }
  return { text, end: comment.end };
}

/** Mintlify derives the anchor from the lowercased heading. */
function slug(name: string) {
  return name.toLowerCase().replaceAll(" ", "-");
}

main();
