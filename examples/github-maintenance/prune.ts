import ts from "typescript";

export type Removal = {
  from: number;
  to: number;
  line: number;
  evidence: { retained: number } | { merged: number };
};

function registration(statement: ts.Statement) {
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return;
  const call = statement.expression;
  const [title, callback] = call.arguments;

  if (
    call.arguments.length !== 2 ||
    !ts.isStringLiteral(title) ||
    /\b(?:todo|fixme|pending|flaky|quarantine)\b|#\d/i.test(title.text) ||
    !ts.isArrowFunction(callback) ||
    callback.parameters.length ||
    call.questionDotToken
  )
    return;
  const skipped = call.expression.getText() === "test.skip";

  if (!skipped && call.expression.getText() !== "test") return;
  let expression = callback.body;

  if (ts.isBlock(expression)) {
    const [line] = expression.statements;

    if (expression.statements.length !== 1 || !ts.isExpressionStatement(line)) return;
    expression = line.expression;
  }

  if (
    !ts.isCallExpression(expression) ||
    expression.questionDotToken ||
    expression.arguments.length === 0 ||
    !/^assert\.(?:equal|strictEqual|deepEqual|deepStrictEqual|ok)$/.test(
      expression.expression.getText(),
    )
  )
    return;

  return { skipped, body: callback.getText(), node: statement };
}

function duplicateTests(file: ts.SourceFile) {
  const imports = file.statements.filter(ts.isImportDeclaration);

  const importsTest = imports.some((node) => {
    const bindings = node.importClause?.namedBindings;

    return (
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "node:test" &&
      !node.importClause?.isTypeOnly &&
      bindings &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some(
        (item) => !item.isTypeOnly && !item.propertyName && item.name.text === "test",
      )
    );
  });

  const importsAssert = imports.some(
    (node) =>
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "node:assert/strict" &&
      node.importClause?.name?.text === "assert" &&
      !node.importClause.isTypeOnly,
  );

  if (!importsTest || !importsAssert || /\b(?:only|beforeEach|afterEach)\s*\(/.test(file.text))
    return [];
  const tests = file.statements.map(registration).filter((entry) => entry !== undefined);
  const removals: Removal[] = [];

  for (const candidate of tests) {
    if (!candidate.skipped || candidate.node.getFullText().trimStart() !== candidate.node.getText())
      continue;
    const keep = tests.find((other) => !other.skipped && candidate.body === other.body);

    if (!keep) continue;
    const start = candidate.node.getStart();
    const from = file.text.lastIndexOf("\n", start - 1) + 1;
    const offset = file.text.indexOf("\n", candidate.node.end);
    const to = offset === -1 ? file.text.length : offset + 1;
    const removed = file.text.slice(from, to);

    if (
      removed.trim() !== candidate.node.getText() ||
      removed.split("\n").length > 10 ||
      /\/[/*]/.test(removed)
    )
      continue;
    removals.push({
      from,
      to,
      line: file.getLineAndCharacterOfPosition(start).line + 1,
      evidence: { retained: file.getLineAndCharacterOfPosition(keep.node.getStart()).line + 1 },
    });
  }

  return removals;
}

function cleanSyntax(text: string) {
  return !ts.transpileModule(text, {
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).diagnostics?.length;
}

export async function candidates(
  path: string,
  text: string,
  merged: (pr: number) => Promise<boolean>,
) {
  if (!text || text.includes("\0") || text.startsWith("\uFEFF") || !cleanSyntax(text)) return [];
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const edits = /\.(?:test|spec)\.[jt]s$/.test(path) ? duplicateTests(file) : [];

  // A nested comment belongs to a surviving statement whose text must stay byte-for-byte intact.
  for (const node of [...file.statements, file.endOfFileToken]) {
    for (const comment of ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []) {
      const raw = text.slice(comment.pos, comment.end);
      const match = /^\/\/ TODO\(drop-after-merge #([1-9]\d{0,8})\): [^\n]{1,160}$/.exec(raw);

      if (!match) continue;
      const from = text.lastIndexOf("\n", comment.pos - 1) + 1;

      if (text.slice(from, comment.pos).trim()) continue;
      const eol = text.indexOf("\n", comment.end);
      const to = eol === -1 ? text.length : eol + 1;

      if (text.slice(from, to).trim() !== raw) continue;
      const pr = Number(match[1]);

      if (await merged(pr))
        edits.push({
          from,
          to,
          line: file.getLineAndCharacterOfPosition(from).line + 1,
          evidence: { merged: pr },
        });
    }
  }

  return edits.sort((a, b) => a.from - b.from);
}

export function remove(text: string, edits: Removal[]) {
  let result = text;
  let start = text.length;

  for (const edit of [...edits].reverse()) {
    if (edit.to > start) throw new Error("Overlapping edits");
    result = result.slice(0, edit.from) + result.slice(edit.to);
    start = edit.from;
  }

  if (!cleanSyntax(result)) return;

  // A missing semicolon can join two surviving statements after a deletion.
  const statements = (source: string) =>
    ts.createSourceFile("candidate.ts", source, ts.ScriptTarget.Latest, true).statements;

  const before = statements(text).filter(
    (node) => !edits.some((edit) => edit.from <= node.getStart() && node.end <= edit.to),
  );

  const after = statements(result);

  if (
    before.length !== after.length ||
    before.some((node, i) => node.getText() !== after[i].getText())
  )
    return;

  return result;
}
