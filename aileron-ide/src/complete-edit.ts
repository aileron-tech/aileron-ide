// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { existsSync, realpathSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import ts from "typescript";
import { findInnermostNodeAtPosition } from "./enrich.ts";
import { evaluateArchPreGate, type ParsedArchRules } from "./pre-tool-gate.ts";
import { planPredictiveTypeInference } from "./predictive-type-vfs.ts";
import { gitAllows } from "./public-import.ts";
import { readIdeEnv } from "./env.ts";
import { forwardField } from "./forward-field.ts";
import { contracts, fillHole } from "./contract-inference.ts";
import type { TsEngine } from "./ts-engine.ts";
import { isValidTsIdentifier } from "./ts-refactor.ts";


interface Step {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly summary: string;
  readonly paths?: readonly string[];
  readonly code?: string;
}

const unsafe = ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void;

function completeObject(node: ts.ObjectLiteralExpression, checker: ts.TypeChecker): Step | undefined {
  const target = checker.getContextualType(node);
  if (!target || !(target.flags & ts.TypeFlags.Object)
    || target.isUnionOrIntersection() || node.properties.hasTrailingComma) return;
  const present = new Set<string>();
  for (const prop of node.properties) {
    if (!(ts.isShorthandPropertyAssignment(prop) || ts.isPropertyAssignment(prop)) || !ts.isIdentifier(prop.name)) return;
    present.add(prop.name.text);
  }
  const names: string[] = [];
  for (const field of target.getProperties()) {
    if (field.flags & ts.SymbolFlags.Optional || present.has(field.name)) continue;
    if (!isValidTsIdentifier(field.name) || !field.declarations?.every(ts.isPropertySignature)) return;
    const local = checker.resolveName(field.name, node, ts.SymbolFlags.Value, false);
    const decl = local?.valueDeclaration;
    if (!local || !decl || decl.getSourceFile() !== node.getSourceFile() || decl.end > node.getStart()
      || !(ts.isParameter(decl) || ts.isVariableDeclaration(decl))) return;
    const actual = checker.getTypeOfSymbolAtLocation(local, node);
    const required = checker.getTypeOfSymbolAtLocation(field, node);
    if ((actual.flags | required.flags) & unsafe || !checker.isTypeAssignableTo(actual, required)) return;
    names.push(field.name);
  }
  if (!names.length) return;
  const start = node.properties.end;
  return {start, end:start, text:(present.size ? ", " : "") + names.join(", "),
    summary:"Completed required fields from matching local bindings: " + names.join(", ")};
}

function completeLocal(id: ts.Identifier, checker: ts.TypeChecker, advisory: boolean): Step | undefined {
  const expr = id.parent;
  if (!ts.isBinaryExpression(expr) || expr.left !== id || expr.operatorToken.kind !== ts.SyntaxKind.EqualsToken
    || !ts.isExpressionStatement(expr.parent) || !ts.isBlock(expr.parent.parent)
    || !ts.isFunctionLike(expr.parent.parent.parent) || !isValidTsIdentifier(id.text)) return;
  const block = expr.parent.parent;
  const type = checker.getTypeAtLocation(expr.right);
  if (type.flags & unsafe || checker.resolveName(id.text, id, ts.SymbolFlags.Value, false)) return;
  const laterUse = block.statements.some(s => {
    if (s.getStart() <= expr.end || !ts.isReturnStatement(s) || !s.expression) return false;
    if (ts.isIdentifier(s.expression)) return s.expression.text === id.text;
    return advisory && ts.isObjectLiteralExpression(s.expression) && s.expression.properties.some(prop =>
      ts.isShorthandPropertyAssignment(prop) ? prop.name.text === id.text :
      ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.initializer) && prop.initializer.text === id.text);
  });
  if (!laterUse) return;
  return {start:id.getStart(), end:id.getStart(), text:"const ",
    summary:`Declared local ${id.text} with inferred type ${checker.typeToString(type)}`};
}

function retainsImport(file: ts.SourceFile, statement: ts.ImportDeclaration): boolean {
  const spec = statement.moduleSpecifier;
  if (!ts.isStringLiteral(spec) || statement.attributes) return false;
  const js = ts.transpileModule(file.text, {
    fileName:file.fileName, compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ESNext},
  }).outputText;
  return ts.createSourceFile("output.js",js,ts.ScriptTarget.ESNext).statements.some(node =>
    ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === spec.text);
}

// A new runtime import evaluates every module forwarded by a public entry.
// Instance field initializers run on construction, static ones run on import.
function declarativeSibling(file: ts.SourceFile): boolean {
  return file.statements.every(s => {
    if (ts.isImportDeclaration(s)) return s.importClause?.isTypeOnly;
    if (ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s) || ts.isFunctionDeclaration(s)) return true;
    if (ts.isVariableStatement(s)) return !!(s.declarationList.flags & ts.NodeFlags.Const) &&
      s.declarationList.declarations.every(d => ts.isIdentifier(d.name) && d.initializer &&
        (ts.isLiteralExpression(d.initializer) || ts.isArrowFunction(d.initializer)));
    if (!ts.isClassDeclaration(s) || s.heritageClauses?.some(c => c.token === ts.SyntaxKind.ExtendsKeyword)
      || ts.getDecorators(s)?.length) return false;
    return s.members.every(m => !ts.isClassStaticBlockDeclaration(m) &&
      !(m.name && ts.isComputedPropertyName(m.name)) &&
      !(ts.canHaveDecorators(m) && ts.getDecorators(m)?.length) &&
      !(ts.isPropertyDeclaration(m) && m.initializer && m.modifiers?.some(t => t.kind === ts.SyntaxKind.StaticKeyword)) &&
      !(ts.isFunctionLike(m) && m.parameters.some(p => ts.getDecorators(p)?.length)));
  });
}

function completeImport(root: string, file: ts.SourceFile, id: ts.Identifier,
  program: ts.Program, rules: ParsedArchRules, advisory: boolean): Step | undefined {
  const first = file.statements[0];
  if (!isValidTsIdentifier(id.text) || /^(?:___|\$infer|\$hole)$/.test(id.text)
    || file.text.startsWith("#!") || first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression)) return;
  const typeOnly = ts.isTypeReferenceNode(id.parent) && id.parent.typeName === id;
  const checker = program.getTypeChecker();
  const argument = advisory && ts.isCallExpression(id.parent) && id.parent.arguments.includes(id);
  const expected = argument ? checker.getContextualType(id) : undefined;
  if (argument && (!expected || expected.flags & unsafe ||
    checker.getTypeAtLocation(id.parent.expression).getCallSignatures().length !== 1)) return;
  if (!argument && !typeOnly && !(ts.isPropertyAssignment(id.parent) && id.parent.initializer === id ||
    ts.isVariableDeclaration(id.parent) && id.parent.initializer === id ||
    ts.isCallExpression(id.parent) && id.parent.expression === id ||
    ts.isReturnStatement(id.parent) || ts.isPropertyAccessExpression(id.parent) && id.parent.expression === id)) return;
  const candidates: Step[] = [];
  for (const policy of rules.publicExports) {
    const owner = rules.modules.find(m => m.id === policy.module);
    for (const path of policy.entrypoints) {
      if (!owner || !path.startsWith(owner.root + "/") || !/^[\w./-]+\.ts$/.test(path)
        || path.split("/").some(part => !part || part === "." || part === "..")) continue;
      const entry = program.getSourceFile(join(root,path));
      if (!entry || entry === file || entry.isDeclarationFile) continue;
      const module = checker.getSymbolAtLocation(entry);
      const exported = module && checker.getExportsOfModule(module).find(s => s.name === id.text);
      if (!exported) continue;
      const binding = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
      if (!(binding.flags & (typeOnly ? ts.SymbolFlags.Type : ts.SymbolFlags.Value))) continue;
      if (expected) {
        const actual = checker.getTypeOfSymbolAtLocation(binding,id);
        if (actual.flags & unsafe || !checker.isTypeAssignableTo(actual,expected)) continue;
      }
      if (policy.entrypoints.length !== 1 || binding.declarations?.length !== 1 ||
        program.getSyntacticDiagnostics(entry).length || program.getSemanticDiagnostics(entry).length) return;
      const implementation = binding.declarations[0]!.getSourceFile();
      const target = relative(root,implementation.fileName);
      if (!target.startsWith(owner.root + "/") || implementation.isDeclarationFile || implementation === file) return;
      // Only extend a multi-source entry if a value import survives type erasure.
      const existing = file.statements.filter(ts.isImportDeclaration).filter(s =>
        checker.getSymbolAtLocation(s.moduleSpecifier) === module);
      const clause = existing[0]?.importClause;
      const list = clause?.namedBindings;
      if (!typeOnly && existing.length === 1 && clause && !clause.isTypeOnly && list && ts.isNamedImports(list)
        && list.elements.some(item => {
          const symbol = checker.getSymbolAtLocation(item.name);
          return !item.isTypeOnly && symbol && (checker.getAliasedSymbol(symbol).flags & ts.SymbolFlags.Value);
        })
        && retainsImport(file,existing[0]!)
        && !list.elements.some(item => (item.propertyName ?? item.name).text === id.text)) {
        const last = list.elements.at(-1);
        if (!last) return;
        candidates.push({start:last.end,end:last.end,text:", " + id.text,paths:[path,target],
          summary:"Added " + id.text + " to the existing public import from " + path});
        continue;
      }
      const paths = [path,target];
      if (!typeOnly && entry !== implementation) {
        for (const s of entry.statements) {
          if (!ts.isExportDeclaration(s) || !s.moduleSpecifier || !ts.isStringLiteral(s.moduleSpecifier)) return;
          if (s.isTypeOnly) continue;
          const other = checker.getSymbolAtLocation(s.moduleSpecifier)?.declarations?.[0];
          if (other === implementation) continue;
          if (!argument || !other || !ts.isSourceFile(other) || other.isDeclarationFile || other === file ||
            !declarativeSibling(other)) return;
          const sibling = relative(root,other.fileName);
          if (!sibling.startsWith(owner.root + "/")) return;
          paths.push(sibling);
        }
      }
      const rel = posix.relative(dirname(file.fileName),entry.fileName);
      const spec = rel.startsWith(".") ? rel : "./" + rel;
      const text = `import ${typeOnly ? "type " : ""}{ ${id.text} } from "${spec}";\n`;
      candidates.push({start:0,end:0,text,paths,summary:`Imported ${id.text} from ${spec} (unique public binding)`});
    }
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

// A named re-export already requests this API. Follow its single local import
// without adding exports to the other module or changing its implementation.
function reExport(root: string, id: ts.Identifier, checker: ts.TypeChecker, rules: ParsedArchRules): Step | undefined {
  const item = id.parent;
  if (!ts.isExportSpecifier(item) || item.propertyName || item.isTypeOnly) return;
  const list = item.parent;
  const node = list.parent;
  const module = node.moduleSpecifier;
  if (!module || !ts.isStringLiteral(module) || node.attributes || node.isTypeOnly || list.elements.length < 2) return;
  const source = checker.getSymbolAtLocation(module)?.declarations?.[0];
  if (!source || !ts.isSourceFile(source)) return;
  const matching = source.statements.flatMap(s => {
    if (!ts.isImportDeclaration(s) || s.attributes || s.importClause?.isTypeOnly) return [];
    const names = s.importClause?.namedBindings;
    if (!names || !ts.isNamedImports(names)) return [];
    return names.elements.filter(x => x.name.text === id.text && !x.propertyName && !x.isTypeOnly);
  });
  const symbol = matching.length === 1 && checker.getSymbolAtLocation(matching[0]!.name);
  if (!symbol || !(symbol.flags & ts.SymbolFlags.Alias)) return;
  const origin = checker.getAliasedSymbol(symbol);
  const target = origin.valueDeclaration?.getSourceFile();
  const file = id.getSourceFile();
  if (!target || target.isDeclarationFile || target === file || origin.name !== id.text) return;
  const paths = [file,source,target].map(f => relative(root,f.fileName));
  const owners = rules.modules.filter(m => paths.every(p => p.startsWith(m.root + "/")));
  if (owners.length !== 1 || paths.some(p => !/^[\w./-]+\.ts$/.test(p)) || /\/\*|\/\//.test(node.getText())) return;
  const rel = posix.relative(dirname(file.fileName),target.fileName);
  const spec = rel.startsWith(".") ? rel : "./" + rel;
  const rest = list.elements.filter(i => i !== item).map(i => i.getText()).join(", ");
  const text = `export { ${rest} } from ${module.getText()};\nexport { ${id.text} } from "${spec}";`;
  return {start:node.getStart(),end:node.end,text,paths,summary:`Re-exported ${id.text} from its declaration in ${spec}`,code:"TS2459"};
}

function* steps(root: string, file: ts.SourceFile, program: ts.Program,
  diagnostics: readonly ts.Diagnostic[], rules: ParsedArchRules | undefined,
  start: number, end: number, delegated = false): Generator<Step> {
  const checker = program.getTypeChecker();
  const inside = (a: number,b: number) => a >= start && b <= end;
  const identifiers: ts.Identifier[] = [];
  for (const d of diagnostics) {
    if (d.start === undefined || !inside(d.start,d.start+(d.length??0))) continue;
    const node = findInnermostNodeAtPosition(file,d.start);
    if (!node || !ts.isIdentifier(node)) continue;
    const parent = node.parent;
    if (delegated && d.code === 2304 && node.text === "___") {
      const replacement = fillHole(node,checker);
      if (replacement !== undefined) yield {start:node.getStart(),end:node.end,text:replacement,
        summary:"Completed the requested expression from its signature and local bindings",code:"TYPE_HOLE"};
    }
    if (d.code === 2459 && rules) {
      const step = reExport(root,node,checker,rules);
      if (step) yield step;
    }
    if (d.code === 2304 && node.text === "___" && ts.isTypeReferenceNode(parent)
      && ts.isVariableDeclaration(parent.parent) && parent.parent.initializer) {
      const type = checker.getBaseTypeOfLiteralType(checker.getTypeAtLocation(parent.parent.initializer));
      if (!(type.flags & (ts.TypeFlags.Number | ts.TypeFlags.Boolean | ts.TypeFlags.String | ts.TypeFlags.BigInt))) continue;
      const text = checker.typeToString(type);
      yield {start:node.getStart(),end:node.end,text,summary:"Inferred initializer type " + text};
    }
    if ((d.code === 2339 || d.code === 2551) && ts.isPropertyAccessExpression(parent)
      && parent.name === node && node.text.length >= 3) {
      const props = checker.getTypeAtLocation(parent.expression).getProperties()
        .filter(p => p.name.startsWith(node.text) && isValidTsIdentifier(p.name));
      const match = props[0];
      if (props.length === 1 && match && !(checker.getTypeOfSymbolAtLocation(match,parent).flags & unsafe)) {
        yield {start:node.getStart(),end:node.end,text:match.name,summary:`Completed .${node.text} as .${match.name} from the receiver type`};
      }
    }
    if (d.code === 2304 || d.code === 2552) identifiers.push(node);
  }
  for (const id of identifiers) {
    const local = completeLocal(id,checker,delegated);
    if (local) yield local;
    const binding = rules && completeImport(root,file,id,program,rules,delegated);
    if (binding) yield binding;
  }
  if (diagnostics.some(d => d.code === 2739 || d.code === 2741 || d.code === 2345 || d.code === 2322)) {
    const visit = (n:ts.Node): Step | undefined => {
      if (ts.isObjectLiteralExpression(n) && inside(n.getStart(),n.end)) {
        const part = completeObject(n,checker);
        if (part) return part;
      }
      return ts.forEachChild(n,visit);
    };
    const part = visit(file);
    if (part) yield part;
  }
  const predicted = planPredictiveTypeInference(program,file.fileName,relative(root,file.fileName));
  if (predicted.tag === "Err") return;
  for (const item of predicted.value.deterministicEdits) {
    if (inside(item.edit.start,item.edit.start+item.edit.length)) {
      yield {start:item.edit.start,end:item.edit.start+item.edit.length,text:item.edit.newText,summary:item.summary};
    }
  }
}

export function allowed(root: string, paths: readonly string[], respect: boolean): boolean {
  try {
    if (respect && !gitAllows(root,paths)) return false;
    return paths.every(p => {
      const file = join(root,p);
      const existing = existsSync(file) ? file : dirname(file);
      return realpathSync(existing) === existing;
    });
  } catch (error) {
    process.stderr.write(`Cannot verify completion paths: ${String(error)}\n`);
    return false;
  }
}

function diagnostics(program: ts.Program, file: ts.SourceFile): string[] {
  return program.getSemanticDiagnostics(file).filter(d => d.category === ts.DiagnosticCategory.Error)
    .map(d => d.code + ":" + ts.flattenDiagnosticMessageText(d.messageText," "));
}

function improved(previous: readonly string[], next: readonly string[]): boolean {
  if (next.length >= previous.length) return false;
  const unmatched = [...previous];
  for (const message of next) {
    const index = unmatched.indexOf(message);
    if (index < 0) return false;
    unmatched.splice(index,1);
  }
  return true;
}

export function explainMissingExport(root: string, path: string, text: string, rules: ParsedArchRules,
  engine: TsEngine, respectGitignore = true): string | undefined {
  if (!path.endsWith(".ts") || !text.includes("import")) return;
  const check = evaluateArchPreGate(path,null,text,rules);
  if (check.tag !== "Block" || !check.reason.includes("ARCH004")) return;
  return engine.withVirtualOverlay(join(root,path),text,(name,ls) => {
    const program = ls.getProgram();
    const file = program?.getSourceFile(name);
    if (!program || !file) return;
    const checker = program.getTypeChecker();
    for (const statement of file.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      const names = statement.importClause?.namedBindings;
      const target = checker.getSymbolAtLocation(statement.moduleSpecifier)?.declarations?.[0];
      if (!names || !ts.isNamedImports(names) || !target || !ts.isSourceFile(target)) continue;
      const rel = relative(root,target.fileName);
      const edge = evaluateArchPreGate(path,null,statement.getText(file),rules);
      if (edge.tag !== "Block" || !edge.reason.includes("ARCH004")) continue;
      const owner = rules.modules.find(m => rel.startsWith(m.root + "/"));
      const policy = rules.publicExports.find(p => p.module === owner?.id);
      const entry = policy?.entrypoints[0];
      if (!entry || policy?.entrypoints.length !== 1 || !allowed(root,[path,entry,rel],respectGitignore)) return;
      const barrel = program.getSourceFile(join(root,entry));
      const symbol = barrel && checker.getSymbolAtLocation(barrel);
      if (!symbol) return;
      const available = checker.getExportsOfModule(symbol);
      const missing = names.elements.map(i => (i.propertyName ?? i.name).text)
        .filter(n => !available.some(s => s.name === n));
      if (missing.length) return `Warning. ARCH004: ${entry} does not export ${missing.join(", ")}. ` +
        "Use an existing public operation or add the requested export there before changing the import.";
    }
  });
}

export interface Completion {
  readonly category: "missing_import" | "predictive_type_inference";
  readonly code: string;
  readonly line: number;
  readonly summary: string;
}

export function completeEdit(root: string, path: string, proposal: string, engine: TsEngine,
  rules: ParsedArchRules | undefined, respectGitignore = true, prior?: string) {
  const abs = join(root,path);
  const fixes: Completion[] = [];
  let content = proposal;
  if (prior && readIdeEnv("COMPLETION_VERSION") === "e-graph-1" && allowed(root, [path], respectGitignore)) {
    const plan = engine.withVirtualOverlay(abs, proposal, (name, ls) => {
      const program = ls.getProgram();
      const file = program?.getSourceFile(name);
      if (!file || !program || file.isDeclarationFile || ls.getSyntacticDiagnostics(name).length) return;
      const change = forwardField(file, prior, program.getTypeChecker());
      return change && {...change, errors: diagnostics(program, file).sort()};
    });
    if (plan && (!rules || evaluateArchPreGate(path, null, plan.content, rules).tag === "Allow")) {
      const valid = engine.withVirtualOverlay(abs, plan.content, (name, ls) => {
        const program = ls.getProgram();
        const file = program?.getSourceFile(name);
        if (!program || !file || ls.getSyntacticDiagnostics(name).length) return false;
        const errors = diagnostics(program, file).sort();
        return errors.length === plan.errors.length && errors.every((e, i) => e === plan.errors[i]);
      });
      if (valid) {
        content = plan.content;
        fixes.push({category: "predictive_type_inference", code: "FORWARD_FIELD", line: plan.line, summary: plan.summary});
      }
    }
  }
  // Each accepted step removes at least one error without introducing another.
  // Rebuild candidates from the updated program, never from stale offsets.
  for (;;) {
    const snapshot = engine.withVirtualOverlay(abs,content,(name,ls) => {
      const program = ls.getProgram();
      const file = program?.getSourceFile(name);
      if (!program || !file || file.isDeclarationFile || ls.getSyntacticDiagnostics(name).length) return;
      const errors = program.getSemanticDiagnostics(file);
      const delegated=prior!==undefined;
      const candidates:Step[]=delegated?[...contracts(root,file,program,prior)]:[];
      if(errors.length)candidates.push(...steps(root,file,program,errors,rules,0,content.length,delegated));
      return {errors:diagnostics(program,file), candidates};
    });
    if (!snapshot?.candidates.length || !fixes.length && !allowed(root,[path],respectGitignore)) break;
    const step = snapshot.candidates.find(candidate => {
      if (candidate.paths?.length && !allowed(root,candidate.paths,respectGitignore)) return false;
      const text = content.slice(0,candidate.start)+candidate.text+content.slice(candidate.end);
      if (rules && evaluateArchPreGate(path,null,text,rules).tag !== "Allow") return false;
      return engine.withVirtualOverlay(abs,text,(name,ls) => {
        const program = ls.getProgram();
        const file = program?.getSourceFile(name);
        return !!program && !!file && !ls.getSyntacticDiagnostics(name).length &&
          (improved(snapshot.errors,diagnostics(program,file)) ||
            candidate.code==="TYPE_CONTRACT" && snapshot.errors.length===0 && diagnostics(program,file).length===0);
      });
    });
    if (!step) break;
    fixes.push({category:step.paths && step.code!=="TYPE_CONTRACT" ? "missing_import" : "predictive_type_inference",
      code:step.code ?? (step.paths ? "TS2304" : "TYPE_INFER"),line:content.slice(0,step.start).split("\n").length,summary:step.summary});
    content = content.slice(0,step.start)+step.text+content.slice(step.end);
  }
  return fixes.length ? {content,fixes} : null;
}
