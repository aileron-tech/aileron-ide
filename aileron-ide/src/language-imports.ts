// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { allowed, type Completion } from "./complete-edit.ts";

interface ImportPlan {
  readonly content: string;
  readonly fixes: readonly Completion[];
}

// Parse buffers only. No project imports, interpreter startup hooks or module downloads.
function inspect(command: string, args: string[], input: string): string | undefined {
  const result = spawnSync(command, args, {
    cwd: "/", input, encoding: "utf8", timeout: 5000,
    env: {PATH: process.env.PATH, GOENV: "off", GOWORK: "off", GOTOOLCHAIN: "local", GOPROXY: "off"},
  });
  return result.status === 0 ? result.stdout : undefined;
}

const pythonAnalysis = String.raw`
import ast, json, symtable, sys
from collections import Counter

def globals_used(scope):
    names = {s.get_name() for s in scope.get_symbols() if s.is_global() and s.is_referenced()}
    for child in scope.get_children():
        names.update(globals_used(child))
    return names

def analyze(source):
    tree = ast.parse(source)
    table = symtable.symtable(source, "<buffer>", "exec")
    imports = {}
    seen = set()
    for stmt in tree.body:
        if not isinstance(stmt, ast.ImportFrom):
            continue
        key = "." * stmt.level + (stmt.module or "")
        if any(n.name == "*" for n in stmt.names):
            sys.exit(0)
        if key in seen or stmt.lineno != stmt.end_lineno or stmt.col_offset or any(n.asname for n in stmt.names):
            imports.pop(key, None)
        elif key != "__future__" and ast.get_source_segment(source, stmt).isascii() and "(" not in ast.get_source_segment(source, stmt):
            imports[key] = stmt
        seen.add(key)
    bound = {s.get_name() for s in table.get_symbols() if s.is_assigned() or s.is_imported()}
    return imports, globals_used(table), bound, table

old, new = json.load(sys.stdin)
prior, used, _, original = analyze(old)
current, reads, bound, _ = analyze(new)
missing = (reads & used) - bound
counts = Counter(node.asname or node.name.split(".")[0] for node in ast.walk(ast.parse(old)) if isinstance(node, ast.alias))
missing = {name for name in missing if counts[name] == 1}
for module, stmt in current.items():
    if module not in prior:
        continue
    for alias in prior[module].names:
        name = alias.name
        if name in missing and not original.lookup(name).is_assigned():
            print(stmt.lineno, stmt.end_col_offset, module, name)
`;

function recoverPython(before: string, proposal: string): ImportPlan | undefined {
  if (!before.includes(" import ") || !proposal.includes(" import ")) return;
  const output = inspect("python3", ["-I", "-S", "-c", pythonAnalysis], JSON.stringify([before, proposal]));
  if (!output) return;
  const lines = proposal.split("\n");
  const fixes: Completion[] = [];
  const rows = output.trim().split("\n");
  const names = rows.map(row => row.split(" ")[3]);
  if (new Set(names).size !== names.length) return;
  for (const row of rows.reverse()) {
    const [number, offset, module, name] = row.split(" ");
    const line = Number(number), at = Number(offset);
    const text = lines[line - 1];
    if (!text || !name || !module || !Number.isInteger(at) || !/^\s*(#.*)?$/.test(text.slice(at))) return;
    lines[line - 1] = text.slice(0, at) + ", " + name + text.slice(at);
    fixes.push({category:"missing_import", code:"PY_IMPORT", line,
      summary:"Restored " + name + " from " + module + " because the original global is still used"});
  }
  const content = lines.join("\n");
  if (inspect("python3", ["-I","-S","-c",pythonAnalysis], JSON.stringify([before,content])) !== "") return;
  return {content,fixes};
}

let goFunctions: ReadonlySet<string> | undefined;
function standardFunctions(): ReadonlySet<string> {
  if (goFunctions) return goFunctions;
  const root = inspect("go", ["env", "GOROOT"], "")?.trim();
  if (!root) return new Set();
  const api = join(root, "api");
  const functions = new Set<string>();
  for (const file of readdirSync(api)) {
    if (!/^go1(?:\.\d+)?\.txt$/.test(file)) continue;
    const source = readFileSync(join(api,file), "utf8");
    for (const hit of source.matchAll(/^pkg (\w+), func ([A-Z]\w*)\(/gm)) {
      functions.add(hit[1] + "." + hit[2]);
    }
  }
  goFunctions = functions;
  return functions;
}

function completeGo(root: string, path: string, before: string, source: string, respect: boolean): ImportPlan | undefined {
  // A single plain import group gives us an insertion point without moving comments or cgo directives.
  const group = /^import \(\r?\n(?:(?:[ \t]*"[\w./-]+"[ \t]*)?\r?\n)+\)/m.exec(source);
  if (!group || (source.match(/^import\b/gm) ?? []).length !== 1 || group[0].includes('"C"')) return;
  if (!/^(?:[ \t]*(?:\/\/[^\n]*)?\r?\n)*package[ \t]+\w+\s*$/.test(source.slice(0,group.index))) return;
  const possible = new Map<string,Set<string>>();
  for (const hit of source.matchAll(/\b([a-z]\w*)\.([A-Z]\w*)\(/g)) {
    const pkg = hit[1]!, selector = pkg + "." + hit[2];
    if (before.includes(selector) || group[0].includes('"' + pkg + '"') || group[0].includes("/" + pkg + '"')) continue;
    const calls = possible.get(pkg) ?? new Set<string>();
    calls.add(selector);
    possible.set(pkg,calls);
  }
  const packages: string[] = [];
  for (const [pkg,calls] of possible) {
    if (![...calls].every(call => standardFunctions().has(call))) continue;
    // Refuse declarations, shadowing, partial selectors and qualified receiver fields.
    const rest = source.replace(new RegExp("\\b" + pkg + "\\.[A-Z]\\w*\\(", "g"), "");
    if (new RegExp("\\b" + pkg + "\\b").test(rest) || source.includes("." + pkg + ".")) continue;
    const dir = dirname(join(root,path));
    const siblings = readdirSync(dir).filter(p => p.endsWith(".go")).map(p => relative(root,join(dir,p))).filter(p => p !== path);
    if (siblings.length && (!allowed(root,siblings,respect) || siblings.some(p =>
      new RegExp("\\b" + pkg + "\\b(?!\\.)").test(readFileSync(join(root,p),"utf8").replaceAll('"'+pkg+'"',""))))) continue;
    // gofmt rewrites AST selectors only. Text in strings and comments cannot establish a use.
    const marker = "AileronSelectorProbe";
    if (source.includes(marker) || ![...calls].every(call =>
      inspect("gofmt", ["-r", call + " -> " + marker], source)?.includes(marker + "("))) continue;
    packages.push(pkg);
  }
  if (!packages.length) return;
  const start = source.indexOf("\n",group.index) + 1;
  const line = source.slice(0,start).split("\n").length;
  const newline = group[0].includes("\r\n") ? "\r\n" : "\n";
  const imports = packages.sort().map(pkg => '\t"' + pkg + '"' + newline).join("");
  const content = source.slice(0,start) + imports + source.slice(start);
  if (!inspect("gofmt", [], content)) return;
  return {content, fixes:packages.map((pkg,index) => ({
    category:"missing_import", code:"GO_IMPORT", line:line + index,
    summary:"Imported " + pkg + " for " + [...possible.get(pkg)!].join(", ") + " from the installed Go API",
  }))};
}

// Work from declarations in the same package, never infer a contract from a test or a path name.
function neighbors(root:string,path:string,respect:boolean){
  const dir=dirname(join(root,path));
  const suffix=path.endsWith(".go")?".go":".py";
  const files=readdirSync(dir,{withFileTypes:true}).filter(item=>item.isFile()&&
    /^[A-Za-z_]\w*\.(py|go)$/.test(item.name)&&item.name.endsWith(suffix)&&
    !/^(?:test_|__init__)/.test(item.name)&&!item.name.endsWith("_test.go"))
    .map(item=>relative(root,join(dir,item.name))).filter(p=>p!==path);
  if(!files.length||!allowed(root,files,respect))return [];
  return files.map(p=>({file:p,source:readFileSync(join(root,p),"utf8")}));
}

// Resolve only an explicit public name. Never import or execute a candidate to inspect it.
const packageExports = String.raw`
import ast, json, keyword, symtable, sys
from collections import defaultdict

before, source, siblings = json.load(sys.stdin)
tree = ast.parse(source)
if sum(isinstance(n, ast.Name) and n.id == "__all__" for n in ast.walk(tree)) != 1:
    sys.exit(0)
exports = next((s for s in tree.body if isinstance(s, ast.Assign) and len(s.targets) == 1
                and isinstance(s.targets[0], ast.Name) and s.targets[0].id == "__all__"), None)
if not exports or exports.col_offset or not isinstance(exports.value, (ast.List, ast.Tuple)):
    sys.exit(0)
if not all(isinstance(n, ast.Constant) and isinstance(n.value, str) and n.value.isidentifier()
           and not keyword.iskeyword(n.value) for n in exports.value.elts):
    sys.exit(0)
if any(isinstance(n, ast.alias) and n.name == "*" for n in ast.walk(tree)):
    sys.exit(0)
table = symtable.symtable(source, "<package>", "exec")
bound = {s.get_name() for s in table.get_symbols() if s.is_assigned() or s.is_imported()}
if "__getattr__" in bound:
    sys.exit(0)
missing = [n.value for n in exports.value.elts if n.value not in bound]
if not missing or len(set(missing)) != len(missing):
    sys.exit(0)

def local_import(s):
    return isinstance(s, ast.ImportFrom) and s.level == 1 and s.module

prior = [s for s in ast.parse(before).body if local_import(s)]
previous = {(s.module, a.name) for s in prior for a in s.names if not a.asname}
loaded = {s.module for s in [*prior, *tree.body] if local_import(s)}
functions = (ast.FunctionDef, ast.AsyncFunctionDef)
def declaration_only(s):
    if isinstance(s, ast.Expr):
        return isinstance(s.value, ast.Constant)
    if isinstance(s, ast.ImportFrom):
        return not s.level and s.module == "__future__"
    if not isinstance(s, functions) or s.decorator_list or s.args.defaults or any(s.args.kw_defaults):
        return False
    annotations = [s.returns] + [n.annotation for n in ast.walk(s.args) if isinstance(n, ast.arg)]
    return all(a is None or isinstance(a, (ast.Name, ast.Constant)) for a in annotations)

providers = defaultdict(list)
units = {item["module"]: ast.parse(item["source"]) for item in siblings}
# Follow unconditional imports from modules the package already loads.
for mod, unit in units.items():
    if mod in loaded and "." not in mod:
        loaded.update(s.module for s in unit.body if local_import(s))
for sibling in siblings:
    mod = sibling["module"]
    unit = units[mod]
    symbols = symtable.symtable(sibling["source"], mod, "exec")
    simple = all(declaration_only(s) for s in unit.body)
    for symbol in symbols.get_symbols():
        name = symbol.get_name()
        if name not in missing or not (symbol.is_assigned() or symbol.is_imported()):
            continue
        defs = [s for s in unit.body if isinstance(s, (*functions, ast.ClassDef)) and s.name == name]
        if not defs and "." not in mod and any(
                local_import(s) and s.module in units and any(a.name == name and not a.asname for a in s.names)
                for s in unit.body):
            continue
        rebound = any(isinstance(n, ast.Name) and n.id == name and isinstance(n.ctx, (ast.Store, ast.Del))
                      for n in ast.walk(unit))
        valid = (len(defs) == 1 and not symbol.is_imported() and not rebound
                 and not any(keyword.iskeyword(part) for part in mod.split("."))
                 and (not isinstance(defs[0], ast.ClassDef) or (mod, name) in previous)
                 and (mod in loaded or simple))
        providers[name].append(mod if valid else None)

groups = defaultdict(list)
for name in missing:
    matches = providers[name]
    if len(matches) == 1 and matches[0]:
        groups[matches[0]].append(name)
lines = source.splitlines(keepends=True)
newline = "\r\n" if "\r\n" in source else "\n"
added = []
changes = []
for mod, names in groups.items():
    imports = [s for s in tree.body if local_import(s) and s.module == mod]
    if imports:
        s = imports[0]
        if len(imports) != 1 or s.lineno != s.end_lineno or any(a.asname for a in s.names):
            continue
        line = lines[s.lineno - 1]
        at = s.end_col_offset
        if not line.isascii() or "(" in line or line[at:].strip().split("#")[0].strip():
            continue
        lines[s.lineno - 1] = line[:at] + ", " + ", ".join(names) + line[at:]
    else:
        added.append("from ." + mod + " import " + ", ".join(names) + newline)
    changes.append("." + mod + " import " + ", ".join(names))
if changes:
    at = exports.lineno - 1
    while at > 0 and not lines[at - 1].strip():
        at -= 1
    lines[at:at] = added
    result = "".join(lines)
    compile(result, "<package>", "exec")
    print(json.dumps([result, exports.lineno, "; ".join(changes)]))
`;

function packageSources(root: string, path: string, respect: boolean) {
  const dir = dirname(join(root,path));
  const modules = neighbors(root,path,respect);
  for (const child of readdirSync(dir,{withFileTypes:true})) {
    if (!child.isDirectory() || !/^[A-Za-z_]\w*$/.test(child.name)) continue;
    const init = join(dir,child.name,"__init__.py");
    if (!existsSync(init) || !allowed(root,[relative(root,init)],respect) || readFileSync(init,"utf8").trim()) continue;
    modules.push(...neighbors(root,relative(root,init),respect));
  }
  return modules.map(({file,source})=>({
    module:relative(dir,join(root,file)).slice(0,-3).replaceAll("/","."),
    source,
  }));
}

function completePackageExports(root:string,path:string,before:string,source:string,respect:boolean):ImportPlan|undefined {
  if (!/(^|\/)__init__\.py$/.test(path) || !source.includes("__all__")) return;
  const siblings = packageSources(root,path,respect);
  if (!siblings.length) return;
  const raw = inspect("python3",["-I","-S","-c",packageExports],JSON.stringify([before,source,siblings]));
  if (!raw) return;
  const [content,line,summary] = JSON.parse(raw);
  if (typeof content !== "string" || !Number.isInteger(line) || typeof summary !== "string") return;
  return {content,fixes:[{category:"missing_import",code:"PY_EXPORT",line,
    summary:"Restored explicit __all__ exports from " + summary}]};
}

const protocolAnalysis=String.raw`
import ast, json, sys, pathlib
before, source, siblings = json.load(sys.stdin)
tree = ast.parse(source)
ports = []
for item in siblings:
    text = item["source"]
    if "Protocol" not in text:
        continue
    mod = ast.parse(text)
    # Adding a runtime import is safe only for a declaration-only sibling.
    if not any(isinstance(n,ast.ImportFrom) and n.module=="typing" and
               any(a.name=="Protocol" and not a.asname for a in n.names) for n in mod.body):
        continue
    if not all(isinstance(n,ast.ClassDef) and not n.decorator_list and not n.keywords and
               len(n.bases)==1 and isinstance(n.bases[0],ast.Name) and n.bases[0].id=="Protocol"
               or isinstance(n,ast.ImportFrom) and n.level==0 and n.module in ("typing","__future__")
               for n in mod.body):
        continue
    if any(isinstance(n,(ast.Call,ast.Subscript,ast.Attribute,ast.Assign,ast.AnnAssign,ast.NamedExpr))
           for n in ast.walk(mod)):
        continue
    if any(not isinstance(m,ast.FunctionDef) or m.decorator_list or m.args.defaults or
           len(m.body)!=1 or not (isinstance(m.body[0],ast.Pass) or isinstance(m.body[0],ast.Expr)
           and isinstance(m.body[0].value,ast.Constant) and m.body[0].value.value is Ellipsis)
           for c in mod.body if isinstance(c,ast.ClassDef) for m in c.body):
        continue
    for cls in mod.body:
        if not isinstance(cls, ast.ClassDef) or len(cls.bases)!=1 or not isinstance(cls.bases[0],ast.Name) or cls.bases[0].id!="Protocol":
            continue
        methods=[m for m in cls.body if isinstance(m,ast.FunctionDef)]
        if len(methods)!=len(cls.body) or not methods:
            continue
        ports.append((pathlib.Path(item["file"]).stem,cls.name,{(m.name,len(m.args.args)-1) for m in methods}))

for fn in tree.body:
    if not isinstance(fn,ast.FunctionDef) or fn.decorator_list or ast.get_source_segment(source,fn) in before:
        continue
    for arg in fn.args.args:
        if arg.annotation and not (isinstance(arg.annotation,ast.Name) and arg.annotation.id=="___"):
            continue
        calls={(c.func.attr,len(c.args)) for c in ast.walk(fn) if isinstance(c,ast.Call)
               and isinstance(c.func,ast.Attribute) and isinstance(c.func.value,ast.Name)
               and c.func.value.id==arg.arg and not c.keywords}
        matches=[(m,p) for m,p,methods in ports if calls and methods==calls]
        if len(matches)!=1:
            continue
        module, name=matches[0]
        exists=any(isinstance(s,ast.ImportFrom) and s.level==1 and s.module==module and
                   any(n.name==name and not n.asname for n in s.names) for s in tree.body)
        if not exists and (any(isinstance(n,ast.Name) and n.id==name or isinstance(n,ast.alias)
                and (n.asname or n.name)==name or isinstance(n,(ast.ClassDef,ast.FunctionDef)) and n.name==name
                for n in ast.walk(tree)) or any(isinstance(n,ast.ImportFrom)
                and any(alias.name=="*" for alias in n.names) for n in tree.body)):
            continue
        lines=source.splitlines(keepends=True)
        line=lines[arg.lineno-1]
        if not line.isascii() or arg.lineno!=arg.end_lineno:
            continue
        tail=line[arg.end_col_offset:]
        if tail.lstrip().startswith("=") and not tail.lstrip()[1:].lstrip().startswith("None"):
            continue
        value=name+(" | None" if tail.lstrip().startswith("=") else "")
        lines[arg.lineno-1]=line[:arg.col_offset]+arg.arg+": "+value+tail
        if not exists:
            pos=fn.lineno-1
            lines.insert(pos, "from ."+module+" import "+name+"\n\n")
        changed="".join(lines)
        compile(changed,"<buffer>","exec")
        print(json.dumps([changed,name,arg.arg,arg.lineno]))
        sys.exit(0)
`;

function pythonContract(root:string,path:string,before:string,source:string,respect:boolean):ImportPlan|undefined{
  if(dirname(path)==="."||!/^def \w+\(/m.test(source)||!/\.\w+\(/.test(source))return;
  const siblings=neighbors(root,path,respect);
  if(!siblings.some(item=>item.source.includes("Protocol")))return;
  const fixes:Completion[]=[];
  let content=source;
  for(;;){
    const raw=inspect("python3",["-I","-S","-c",protocolAnalysis],JSON.stringify([before,content,siblings]));
    if(!raw)break;
    const [changed,name,arg,line]=JSON.parse(raw);
    if(typeof changed!=="string"||changed===content||typeof name!=="string"||typeof arg!=="string"||typeof line!=="number")break;
    content=changed;
    fixes.push({category:"predictive_type_inference",code:"PY_PROTOCOL",line,summary:"Inferred "+name+" for "+arg+" from its method calls"});
  }
  return fixes.length?{content,fixes}:undefined;
}

function goContract(root:string,path:string,before:string,source:string,respect:boolean):ImportPlan|undefined{
  if(!/\binterface\s*\{/.test(source)||!/^func \w+\(/m.test(source)||!inspect("gofmt",[],source))return;
  const pkg=source.match(/^package (\w+)/m)?.[1];
  if(!pkg)return;
  const declarations=neighbors(root,path,respect).filter(item=>item.source.match(/^package (\w+)/m)?.[1]===pkg)
    .flatMap(item=>[...item.source.matchAll(/^type (\w+) interface\s*\{([^{}]+)\}/gm)]
      .filter(m=>!inGoLiteral(item.source,m.index!)));
  const edits:{start:number;end:number;text:string}[]=[];
  const fixes:Completion[]=[];
  const ports=[...source.matchAll(/^type (\w+) interface\s*\{([^{}]+)\}[ \t]*(?:\r?\n|$)/gm)]
    .filter(m=>!inGoLiteral(source,m.index!));
  for(const port of ports){
    const name=port[1]!;
    if(new RegExp("^type\\s+"+name+"\\b","m").test(before)||ports.filter(p=>p[1]===name).length!==1)continue;
    const peers=declarations.filter(m=>m[1]===name);
    if(peers.length!==1||/[\\/]/.test(port[2]!)||/\/\/\s*(?:go:build|\+build)/.test(peers[0]!.input!))continue;
    const signature=(methods:string)=>methods.trim().replace(/\s+/g," ");
    if(signature(port[2]!)!==signature(peers[0]![2]!))continue;
    edits.push({start:port.index!,end:port.index!+port[0].length,text:""});
    fixes.push({category:"predictive_type_inference",code:"GO_REUSE_PORT",line:source.slice(0,port.index).split("\n").length,
      summary:"Reused identical same-package interface "+name});
  }
  for(const match of source.matchAll(/^func \w+\([^)]*?\b(\w+)\s+(interface\s*\{([^{}]+)\})/gm)){
    const [header,arg,signature,methods]=match;
    if(!arg||!signature||!methods||before.includes(header)||inGoLiteral(source,match.index!))continue;
    const shape=methods.trim().replace(/\s+/g," ");
    if(!/^\w+\([^)]*\)\s+[\w.]+$/.test(shape))continue;
    const candidates=declarations.filter(m=>m[2]!.trim().replace(/\s+/g," ")===shape);
    const name=candidates[0]?.[1];
    if(!name||candidates.length!==1||!source.slice(match.index!+header.length).split(/^}/m)[0]!.includes(arg+"."+shape.split("(")[0]+"("))continue;
    const end=match.index!+header.length;
    edits.push({start:end-signature.length,end,text:name});
    fixes.push({category:"predictive_type_inference",code:"GO_INTERFACE",line:source.slice(0,end).split("\n").length,
      summary:"Reused same-package interface "+name+" for "+arg+" with the same method signature"});
  }
  if(!edits.length)return;
  let content=source;
  for(const edit of edits.sort((a,b)=>b.start-a.start))content=content.slice(0,edit.start)+edit.text+content.slice(edit.end);
  return inspect("gofmt",[],content)?{content,fixes}:undefined;
}

function inGoLiteral(source:string,index:number){
  for(const hit of source.matchAll(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|\x60[^\x60]*\x60|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g)){
    if(hit.index!>index)break;
    if(hit.index!+hit[0].length>index)return true;
  }
  return false;
}

export function completeLanguageImports(root: string, path: string, before: string, source: string,
  respect: boolean, advisory=false): ImportPlan | undefined {
  try {
    const py=path.endsWith(".py");
    const imports=py?recoverPython(before,source):completeGo(root,path,before,source,respect);
    if(!advisory)return imports;
    const updated=imports?.content??source;
    const exportsPlan=py?completePackageExports(root,path,before,updated,respect):undefined;
    const contract=(py?pythonContract:goContract)(root,path,before,exportsPlan?.content??updated,respect);
    if (!contract && !exportsPlan) return imports;
    return {content:contract?.content ?? exportsPlan?.content ?? updated,
      fixes:[...imports?.fixes??[],...exportsPlan?.fixes??[],...contract?.fixes??[]]};
  } catch (error) {
    process.stderr.write("Import analysis unavailable: " + String(error) + "\n");
    return;
  }
}
