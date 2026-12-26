# Checking examples in advisory E

With --arch-admission warn and --autofix true, E exposes a repl tool
backed by QuickJS. Its code argument is synchronous JavaScript. The
agent can include the call immediately after the edits in one reply.

E executes that scenario before the last edit commits, including earlier
successful edits, the pending content and any companion patches. E then
checks the current buffer again and sends that result to the agent.
It never treats an old draft as the current result. The preview does
not change transaction boundaries. An example failure is advisory.

## Example

Suppose src/index.ts exports lookup(key, directory). The directory is a
typed port with get(key) and set(key, value). The method returns a name
and writes it to the directory on the first miss.

```js
const api = load("src/index.ts");
const directory = mock("src/index.ts", "lookup", 1);
check("miss", () => api.lookup("a", directory), "Ada");
check("hit", () => api.lookup("a", directory), "Ada");
check("one write", () => calls(directory), [
  ["get", "a"], ["set", "a", "Ada"], ["get", "a"]
]);
```

The port can also come from an exported interface or type alias through
mock("src/ports.ts", "Directory"). The parameter index is zero based.
The TypeScript checker supplies the method types. A compatible pair
of get and set methods shares a fresh Map per mock. A miss returns
the declared absence value. Other methods use synthetic values derived
from their return types. Overloaded and unsupported signatures can
leave a scenario unverified. For custom behavior, mock also accepts
an object of functions. calls records arguments at call time.

## Evidence and limits

The existing automatic turn preview uses the same generator without a
model request. It exercises cold and warm returns and omits trailing
optional parameters to surface broken defaults. A returned value alone
does not establish that a requirement holds. A scenario supplies the
expected output independently and receives actual values and errors.
The result describes only the examples executed. It does not certify
full correctness, architecture, test coverage or native runtimes.

The VM has a fresh heap per evaluation and no host bindings for files,
network or processes. It can execute literal TypeScript entrypoints
and their relative import closure from the VFS. Workspace visibility,
respect_gitignore, preview size and VM limits apply. Keep checks small,
synchronous and JSON-compatible. Missing examples, unavailable modules
and VM timeouts cannot yield a passing verdict.
