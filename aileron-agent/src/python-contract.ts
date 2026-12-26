// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import { spawnSync } from "node:child_process";

// Keep the helper and all registered factories intact. Only bypass the exact
// unconfigured branch at the requested call site, never a provider exception.
const coldStore = String.raw`
import ast,json,sys
text,service,param,provider,implementation = json.load(sys.stdin)
tree = ast.parse(text)
def function(name):
    matches = [f for f in tree.body if isinstance(f,ast.FunctionDef) and f.name == name]
    if len(matches) != 1 or matches[0].decorator_list: sys.exit()
    return matches[0]
def body(fn):
    return fn.body[1:] if ast.get_docstring(fn) is not None else fn.body
def simple_call(node):
    return isinstance(node,ast.Call) and isinstance(node.func,ast.Name) and not node.args and not node.keywords
def guard(node):
    if not isinstance(node,ast.If) or node.orelse or len(node.body)!=1: sys.exit()
    test=node.test
    if not (isinstance(test,ast.Compare) and isinstance(test.left,ast.Name) and len(test.ops)==1 and
            isinstance(test.ops[0],ast.Is) and isinstance(test.comparators[0],ast.Constant) and
            test.comparators[0].value is None): sys.exit()
    return test.left.id
fn=function(service)
if not fn.args.args or fn.args.args[-1].arg != param or not fn.args.defaults: sys.exit()
default=fn.args.defaults[-1]
if not isinstance(default,ast.Constant) or default.value is not None: sys.exit()
statements=body(fn)
# Preserve a resolver that selects the argument or a registered singleton.
# Only fill its empty result when the factory has not been installed.
def complete_resolver(stmt):
    if len(stmt.targets)!=1 or not isinstance(stmt.targets[0],ast.Name) or not isinstance(stmt.value,ast.Call): sys.exit()
    call=stmt.value
    if not isinstance(call.func,ast.Name) or len(call.args)!=1 or call.keywords or ast.unparse(call.args[0])!=param: sys.exit()
    helper=function(call.func.id)
    if len(helper.args.args)!=1 or helper.args.posonlyargs or helper.args.kwonlyargs or helper.args.vararg or helper.args.kwarg: sys.exit()
    arg=helper.args.args[0].arg
    steps=body(helper)
    if len(steps)!=4 or not isinstance(steps[1],ast.Global) or len(steps[1].names)!=1: sys.exit()
    current=steps[1].names[0]
    if not isinstance(steps[2],ast.If) or len(steps[2].body)!=1: sys.exit()
    assignment=steps[2].body[0]
    if not isinstance(assignment,ast.Assign) or not simple_call(assignment.value): sys.exit()
    factory=assignment.value.func.id
    expected=ast.parse(f"""if {arg} is not None:
    return {arg}
global {current}
if {current} is None and {factory} is not None:
    {current} = {factory}()
return {current}""").body
    if [ast.dump(n) for n in expected]!=[ast.dump(n) for n in steps]: sys.exit()
    empty={n.target.id for n in tree.body if isinstance(n,ast.AnnAssign) and isinstance(n.target,ast.Name)
           and isinstance(n.value,ast.Constant) and n.value.value is None}
    if not {current,factory} <= empty or len({current,factory,arg,provider})!=4: sys.exit()
    target=stmt.targets[0].id
    if any((isinstance(n,ast.Name) and n.id==provider) or (isinstance(n,ast.arg) and n.arg==provider) for n in ast.walk(tree)): sys.exit()
    if [n.func.attr for line in statements[1:] for n in ast.walk(line) if isinstance(n,ast.Call) and
        isinstance(n.func,ast.Attribute) and ast.unparse(n.func.value)==target]!=["get","set"]: sys.exit()
    lines=text.splitlines(True)
    lines.insert(stmt.end_lineno, f"    if {target} is None:\n        {target} = {provider}()\n")
    out="".join(lines)
    ast.parse(out)
    sys.stdout.write(out)
    sys.exit()
if statements and isinstance(statements[0],ast.Assign): complete_resolver(statements[0])
if not statements or guard(statements[0]) != param: sys.exit()
assignment=statements[0].body[0]
if not (isinstance(assignment,ast.Assign) and len(assignment.targets)==1 and
        isinstance(assignment.targets[0],ast.Name) and assignment.targets[0].id==param and
        (simple_call(assignment.value) or isinstance(assignment.value,ast.IfExp))): sys.exit()
call=assignment.value
if not {"get","set"} <= {n.attr for n in ast.walk(fn) if isinstance(n,ast.Attribute) and isinstance(n.value,ast.Name) and n.value.id==param}: sys.exit()
if call.lineno!=call.end_lineno: sys.exit()
lines=text.encode().splitlines(True)
line=lines[call.lineno-1]
# Only replace a do-nothing default. Leave the configured factory and
# the argument branch untouched. No decorators, bases or extra statements.
if isinstance(call,ast.IfExp):
    if not simple_call(call.body) or not simple_call(call.orelse): sys.exit()
    factory=call.body.func.id
    if ast.dump(call.test)!=ast.dump(ast.parse(factory+" is not None",mode="eval").body): sys.exit()
    if not any(isinstance(n,ast.AnnAssign) and isinstance(n.target,ast.Name) and n.target.id==factory
               and isinstance(n.value,ast.Constant) and n.value.value is None for n in tree.body): sys.exit()
    fallback=call.orelse
    classes=[c for c in tree.body if isinstance(c,ast.ClassDef) and c.name==fallback.func.id]
    if len(classes)!=1 or not classes[0].name.startswith("_"): sys.exit()
    cls=classes[0]
    if cls.bases or cls.keywords or cls.decorator_list or len(cls.body)!=2: sys.exit()
    for method,(name,count) in zip(cls.body,[("get",2),("set",3)]):
        if not isinstance(method,ast.FunctionDef) or method.name!=name or method.decorator_list: sys.exit()
        args=method.args
        if len(args.args)!=count or args.vararg or args.kwarg or args.kwonlyargs or args.posonlyargs or args.defaults: sys.exit()
        if len(method.body)!=1 or ast.dump(method.body[0])!=ast.dump(ast.parse("return None").body[0]): sys.exit()
    if any(isinstance(n,ast.Name) and n.id==provider or isinstance(n,ast.arg) and n.arg in
           (provider,factory,cls.name) for n in ast.walk(tree)): sys.exit()
    if any(isinstance(n,ast.Name) and n.id==cls.name and n is not fallback.func for n in ast.walk(tree)): sys.exit()
    lines[fallback.lineno-1]=line[:fallback.col_offset]+(provider+"()").encode()+line[fallback.end_col_offset:]
    out=b"".join(lines)
    ast.parse(out)
    sys.stdout.buffer.write(out)
    sys.exit()
# A private copy is interchangeable only if it has no other users and
# matches the verified implementation down to each method body.
copies=[c for c in tree.body if isinstance(c,ast.ClassDef) and c.name==call.func.id]
if copies:
    if len(copies)!=1 or not implementation: sys.exit()
    cls=copies[0]
    if not cls.name.startswith("_") or cls.decorator_list: sys.exit()
    if [n for n in ast.walk(tree) if isinstance(n,ast.Name) and n.id==cls.name]!=[call.func]: sys.exit()
    if any(isinstance(n,(ast.Name,ast.arg)) and getattr(n,"id",getattr(n,"arg",None))==provider for n in ast.walk(tree)): sys.exit()
    cls.name=provider
    cls.body=body(cls)
    if ast.dump(cls)!=ast.dump(ast.parse(implementation).body[0]): sys.exit()
    lines[call.lineno-1]=line[:call.col_offset]+(provider+"()").encode()+line[call.end_col_offset:]
    del lines[cls.lineno-1:cls.end_lineno]
    out=b"".join(lines)
    ast.parse(out)
    sys.stdout.buffer.write(out)
    sys.exit()
helper=function(call.func.id)
if helper.args.args or helper.args.kwonlyargs or helper.args.posonlyargs or helper.args.vararg or helper.args.kwarg: sys.exit()
steps=body(helper)
if len(steps)!=2: sys.exit()
factory=guard(steps[0])
failure=steps[0].body[0]
if not (isinstance(failure,ast.Raise) and not failure.cause and isinstance(failure.exc,ast.Call)
        and isinstance(failure.exc.func,ast.Name) and failure.exc.func.id=="RuntimeError"
        and not failure.exc.keywords and all(isinstance(a,ast.Constant) for a in failure.exc.args)
        and isinstance(steps[1],ast.Return) and simple_call(steps[1].value)
        and steps[1].value.func.id==factory): sys.exit()
if not any(isinstance(n,ast.AnnAssign) and isinstance(n.target,ast.Name) and n.target.id==factory
           and isinstance(n.value,ast.Constant) and n.value.value is None for n in tree.body): sys.exit()
if any(isinstance(n,ast.arg) and n.arg in (factory,provider) or isinstance(n,ast.Name) and isinstance(n.ctx,ast.Store) and n.id in (factory,provider) for n in ast.walk(fn)): sys.exit()
lines[call.lineno-1]=line[:call.col_offset]+(provider+"() if "+factory+" is None else ").encode()+line[call.col_offset:]
out=b"".join(lines)
ast.parse(out)
sys.stdout.buffer.write(out)
`;
export function supplyPythonStore(text: string, service: string, param: string, provider: string, implementation?: string) {
  const result = spawnSync("python3", ["-I", "-S", "-c", coldStore], {
    input: JSON.stringify([text, service, param, provider, implementation]),
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.status !== 0) throw Error("Python default inspection unavailable");
  return result.stdout || undefined;
}

// Parse only. Workspace modules never enter the host Python interpreter.
const publish = String.raw`
import ast, json, sys
source, barrel, module, name = json.load(sys.stdin)
defs = [n for n in ast.parse(source).body if isinstance(n, (ast.FunctionDef,ast.AsyncFunctionDef)) and n.name == name]
if len(defs) != 1: sys.exit()
tree = ast.parse(barrel)
imports = [n for n in tree.body if isinstance(n,ast.ImportFrom) and n.module == module and n.level == 1]
lists = [n.value for n in tree.body if isinstance(n,ast.Assign) and len(n.targets)==1 and isinstance(n.targets[0],ast.Name) and n.targets[0].id=='__all__']
if len(imports)!=1 or len(lists)!=1 or not isinstance(lists[0],ast.List): sys.exit()
names = ast.literal_eval(lists[0])
if not all(isinstance(s,str) for s in names): sys.exit()
if any(not isinstance(n,(ast.ImportFrom,ast.Assign)) or (isinstance(n,ast.Assign) and n.value is not lists[0]) for n in tree.body): sys.exit()
if any(a.name=='*' or ((a.asname or a.name)==name and (n!=imports[0] or a.name!=name)) for n in tree.body if isinstance(n,ast.ImportFrom) for a in n.names): sys.exit()
buf = barrel.encode()
if name not in names:
    end = lists[0].end_col_offset + sum(map(len,buf.splitlines(True)[:lists[0].end_lineno-1])) - 1
    head = buf[:end].rstrip()
    sep = b'' if not names else (b' ' if head.endswith(b',') else b', ')
    buf = head + sep + json.dumps(name).encode() + buf[len(head):]
if not any((a.asname or a.name)==name for a in imports[0].names):
    buf = ('from .'+module+' import '+name+'\n').encode()+buf
ast.parse(buf)
sys.stdout.buffer.write(buf)
`;
export function publishPython(source: string, barrel: string, module: string, name: string) {
  const result = spawnSync("python3", ["-I", "-S", "-c", publish], {
    input: JSON.stringify([source, barrel, module, name]),
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.status !== 0) throw Error("Python export unavailable");
  return result.stdout || barrel;
}
// Parse the edited function and the existing controller. Never import project code here.
const adapter = String.raw`
import ast, json, sys
source, controller, provider, outer, module, impl, file, name, signature=json.load(sys.stdin)
def only(xs):
    if len(xs)!=1: sys.exit()
    return xs[0]
def functions(text):
    return [n for n in ast.parse(text).body if isinstance(n,ast.FunctionDef)]
def exported(src, path, target):
    return any(isinstance(n,ast.ImportFrom) and n.module==path and any(a.name==target and not a.asname for a in n.names) for n in ast.parse(src).body)
fn=only([n for n in functions(source) if n.name==name])
goal=ast.parse('def '+signature+': pass').body[0]
if not isinstance(goal, ast.FunctionDef) or not fn.returns or not goal.returns or ast.unparse(fn.returns)!=ast.unparse(goal.returns): sys.exit()
params=goal.args.args
if not params or not fn.args.defaults or len(fn.args.args)!=len(params)+1 or any(n.annotation is None for n in params+fn.args.args[:-1]): sys.exit()
types=[ast.unparse(n.annotation) for n in params]
if len(types)!=len(set(types)) or types!=[ast.unparse(n.annotation) for n in fn.args.args[:-1]]: sys.exit()
if any(n.name==goal.name for n in functions(controller)): sys.exit()
names=[n.arg for n in params]
peer=only([n for n in functions(controller) if [ast.unparse(a) for a in n.args.args]==[ast.unparse(a) for a in params] and len(n.body)==1 and isinstance(n.body[0],ast.Return)])
call=peer.body[0].value
if not isinstance(call,ast.Call) or not isinstance(call.func,ast.Name) or not exported(controller,module,call.func.id) or names!=[ast.unparse(n) for n in call.args]: sys.exit()
port=fn.args.args[-1].arg
method=only(list({n.func.attr for n in ast.walk(fn) if isinstance(n,ast.Call) and isinstance(n.func,ast.Attribute) and ast.unparse(n.func.value)==port and not n.args}))
providers=[c.name for c in ast.parse(provider).body if isinstance(c,ast.ClassDef) and exported(outer,file,c.name) and not c.decorator_list and not c.bases and not any(getattr(m,'name',None)=='__init__' for m in c.body) and any(isinstance(m,ast.FunctionDef) and m.name==method and len(m.args.args)==1 for m in c.body)]
ctor=only(providers)
if any(n in controller for n in (ctor,name)): sys.exit()
code='from '+module+' import '+name+'\nfrom '+impl+' import '+ctor+'\n'+controller.rstrip()+'\n\n\ndef '+signature+':\n    return '+name+'('+', '.join(names+[ctor+'()'])+')\n'
ast.parse(code)
sys.stdout.write(code)
`;
export function forwardPython(
  source: string,
  controller: string,
  provider: string,
  outer: string,
  module: string,
  impl: string,
  file: string,
  name: string,
  signature: string,
) {
  if (!/^\w+\([\w:, ]+\) -> [\w\[\], |]+$/.test(signature)) return;
  const result = spawnSync("python3", ["-I", "-S", "-c", adapter], {
    input: JSON.stringify([source, controller, provider, outer, module, impl, file, name, signature]),
    encoding: "utf8",
    timeout: 5000,
  });
  if (result.status !== 0) throw Error("Python adapter unavailable");
  return result.stdout || undefined;
}
