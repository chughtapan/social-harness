/** @file Selects the contracts TypeDoc publishes and exposes the fields Effect schemas define. */
import { Order } from "effect";
import assert from "node:assert/strict";
import { basename } from "node:path";
import {
  Application,
  type Context,
  Converter,
  type DeclarationReflection,
  ReflectionKind as Kind,
  type SomeType,
  UnionType,
} from "typedoc";
import {
  type MarkdownApplication,
  MarkdownPageEvent,
  MarkdownRendererEvent,
} from "typedoc-plugin-markdown";
import ts from "typescript";

/** Each page's sections, in order. A slash in a title puts the page in a folder. */
const PAGES = {
  Identity: ["Agent identity"],
  Messages: ["Messages"],
  Conversations: ["Conversation operations"],
  Norms: ["Norm definition", "Preconditions", "Effects"],
  "Norm evaluation": ["Instances"],
  "Firewall/Service": ["Firewall rules"],
  "Firewall/Rules": ["Rule types"],
  "Monitoring/Observations": ["Observations"],
  "Monitoring/Signatures": ["Signatures"],
  "Decision provider": ["Questions and answers"],
  Events: [
    "Events",
    "Conversation events",
    "Firewall events",
    "Monitoring events",
  ],
  Storage: ["Event store"],
  Management: ["Configuration revisions"],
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

/** TypeDoc loads this plugin alongside the Markdown renderer. */
export function load(app: MarkdownApplication) {
  const titles = new Map<string, string>();
  const schemas = new Map<ts.Type, ts.Symbol>();
  app.on(Application.EVENT_BOOTSTRAP_END, () => {
    app.options.setValue("categoryOrder", Object.values(PAGES).flat());
  });
  app.converter.on(Converter.EVENT_CREATE_PROJECT, (context) => {
    const sections = new Map<string, Context>();
    for (const [title, categories] of Object.entries(PAGES)) {
      const path = title.toLowerCase().replaceAll(" ", "-");
      titles.set(
        path,
        title === "Firewall/Service" ? "Firewall service" : basename(title),
      );
      const page = context.createDeclarationReflection(
        Kind.Module,
        undefined,
        undefined,
        path,
      );
      context.finalizeDeclarationReflection(page);
      for (const category of categories) {
        sections.set(category, context.withScope(page));
      }
    }
    schemas.clear();
    publish(context, sections, schemas);
  });

  app.converter.on(Converter.EVENT_CREATE_DECLARATION, (scope, member) => {
    if (member.kind === Kind.Property) {
      publishField(scope, member, schemas);
    }
  });

  // Keep mapped return types tied to the caller’s keys.
  app.converter.on(
    Converter.EVENT_CREATE_SIGNATURE,
    (context, signature, node) => {
      if (node && ts.isMethodSignature(node) && node.type) {
        context.project.removeTypeReflections(signature.type);
        signature.type = context.converter.convertType(
          context.withScope(signature),
          node.type,
        );
      }
    },
  );

  // Mintlify owns the index and uses the page title in its sidebar.
  app.renderer.on(MarkdownRendererEvent.BEGIN, ({ pages, project }) => {
    const index = pages.findIndex((page) => page.model === project);
    if (index >= 0) {
      pages.splice(index, 1);
    }
  });
  app.renderer.on(MarkdownPageEvent.END, (page) => {
    const title = titles.get(page.model.name);
    assert(title);
    // Mintlify serves absolute links without the source file extension.
    const contents = page.contents.replaceAll(
      /(\]\(\/reference\/[\w/-]+)\.mdx(?=[#)])/g,
      "$1",
    );
    page.contents = `---\ntitle: ${title}\n---\n\n${contents}`;
  });
}

function publish(
  context: Context,
  sections: ReadonlyMap<string, Context>,
  schemas: Map<ts.Type, ts.Symbol>,
) {
  const declarations = [];
  const files = context.program.getRootFileNames().toSorted(Order.string);
  for (const file of files) {
    const statements = context.program.getSourceFile(file)?.statements ?? [];
    for (const node of statements) {
      const tag = ts
        .getJSDocTags(node)
        .find((item) => item.tagName.text === "category");
      if (!tag) {
        continue;
      }
      const category = ts.getTextOfJSDocComment(tag.comment) ?? "";
      const page = sections.get(category);
      assert(page, `Unknown Reference category: ${category}`);
      assert(ts.isDeclarationStatement(node) && node.name);
      const symbol = context.expectSymbolAtLocation(node.name);
      const type = context.checker.getTypeAtLocation(node);
      if (
        ts.isTypeAliasDeclaration(node) &&
        (ts.isTypeQueryNode(node.type) ||
          (ts.isTypeReferenceNode(node.type) &&
            node.type.typeName.getText() === "Config.Config.Success"))
      ) {
        schemas.set(type, symbol);
      }
      declarations.push({ page, node, type, symbol });
    }
  }

  for (const { page, node, type, symbol } of declarations) {
    if (ts.isClassDeclaration(node) || schemas.get(type) === symbol) {
      publishSchema(page, node, type, symbol, schemas);
    } else {
      // Keep the names written in service signatures, including imported types.
      const scope = page.withScope(page.scope);
      scope.convertingTypeNode = true;
      scope.converter.convertSymbol(scope, symbol);
    }
  }
  removeDuplicates(context);
}

function removeDuplicates({ project }: Context) {
  // A derived interface links to its base, which lists the shared fields.
  for (const field of project.getReflectionsByKind(Kind.Property)) {
    if (
      field.isDeclaration() &&
      field.inheritedFrom &&
      field.parent?.kind === Kind.Interface
    ) {
      project.removeReflection(field);
    }
  }
  // A service's Context tag shares the interface's name.
  for (const tag of project.getReflectionsByKind(Kind.Variable)) {
    project.removeReflection(tag);
  }
}

type Schemas = ReadonlyMap<ts.Type, ts.Symbol>;

function publishField(
  scope: Context,
  member: DeclarationReflection,
  schemas: Schemas,
) {
  if (scope.convertingTypeNode) {
    if (
      member.type?.type === "reflection" &&
      member.type.declaration.signatures
    ) {
      // TypeDoc shows generic constraints on methods but omits them in property tables.
      member.kind = Kind.Method;
      for (const signature of member.type.declaration.signatures) {
        signature.name = member.name;
      }
      scope.project.mergeReflections(member.type.declaration, member);
      delete member.type;
    }
    return;
  }
  const symbol = scope.getSymbolFromReflection(member);
  if (!symbol) {
    return;
  }
  // Effect initializes fields with validators.
  delete member.defaultValue;
  const type = scope.checker.getTypeOfSymbol(symbol);
  if (member.parent?.kind === Kind.TypeLiteral) {
    if (symbol.declarations?.some(ts.isPropertyAssignment)) {
      delete member.comment;
    }
    const named = schemas.get(type);
    if (named) {
      scope.project.removeTypeReflections(member.type);
      member.type = scope.createSymbolReference(named, scope);
    }
  } else {
    const value = member.flags.isOptional ? type.getNonNullableType() : type;
    scope.project.removeTypeReflections(member.type);
    member.type = fieldType(scope.withScope(member), value, schemas);
  }
}

function publishSchema(
  page: Context,
  node: ts.Node,
  type: ts.Type,
  symbol: ts.Symbol,
  schemas: Schemas,
) {
  const shape = ts.isClassDeclaration(node) ? Kind.Class : Kind.Interface;
  const kind = type.isUnionOrIntersection() ? Kind.TypeAlias : shape;
  const entry = page.createDeclarationReflection(kind, symbol, undefined);
  entry.comment = page.getNodeComment(node, false);
  page.finalizeDeclarationReflection(entry);
  const scope = page.withScope(entry);
  if (type.isUnionOrIntersection()) {
    entry.type = fieldType(scope, type, schemas, symbol);
    return;
  }
  const members = ts.isClassDeclaration(node)
    ? classFields(scope, entry, node, type)
    : type.getProperties();
  for (const member of members) {
    scope.converter.convertSymbol(scope, member);
  }
}

/** Schema.Class and TaggedError expose the declared fields and inherit Effect's implementation. */
function classFields(
  scope: Context,
  entry: DeclarationReflection,
  node: ts.ClassDeclaration,
  type: ts.Type,
) {
  const base = node.heritageClauses?.[0]?.types[0];
  assert(base && ts.isCallExpression(base.expression));
  const factory = base.expression.expression;
  if (
    ts.isCallExpression(factory) &&
    ts.isPropertyAccessExpression(factory.expression) &&
    factory.expression.name.text === "extend"
  ) {
    const parent = scope.expectSymbolAtLocation(factory.expression.expression);
    entry.extendedTypes = [scope.createSymbolReference(parent, scope)];
  }
  return type
    .getProperties()
    .filter((member) =>
      member.declarations?.some(
        (field) => ts.findAncestor(field, ts.isHeritageClause) === base.parent,
      ),
    );
}

function fieldType(
  scope: Context,
  type: ts.Type,
  schemas: Schemas,
  owner?: ts.Symbol,
): SomeType {
  const name = schemas.get(type);
  if (name && name !== owner) {
    return scope.createSymbolReference(name, scope);
  }
  if (type.isUnion() && !(type.flags & ts.TypeFlags.Boolean)) {
    return new UnionType(
      type.types.map((part) => fieldType(scope, part, schemas)),
    );
  }
  const result = scope.converter.convertType(scope, type);
  const array = result.type === "typeOperator" ? result.target : result;
  if (array.type === "array") {
    const item = type.getNumberIndexType();
    assert(item);
    const named = schemas.get(item);
    if (named) {
      scope.project.removeTypeReflections(array.elementType);
      array.elementType = scope.createSymbolReference(named, scope);
    }
  }
  return result;
}
