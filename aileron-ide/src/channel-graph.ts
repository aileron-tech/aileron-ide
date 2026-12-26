// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

/**
 * Pure static Channel & Contract Graph (MQ Topics, HTTP Routes, DB Tables, EventBus).
 * Extracts cross-module producer/consumer channel endpoints from static BehaviorIR
 * (Python, Go, TypeScript/JavaScript) and links them into an augmented IRProgram
 * with ZERO execution of target user code.
 */
import {
  classifyOperationSemantics,
  JS_BUILTIN_RECEIVERS,
} from "./effect-capability-graph.ts";
import {
  moduleKey,
  type IRExpr,
  type IRModule,
  type IRProgram,
  type LinkedEdge,
} from "./graph-evaluator.ts";

export type ChannelKind = "mq-topic" | "http-route" | "db-table" | "event-bus";

export type ChannelRole = "producer" | "consumer";

export interface ChannelEndpoint {
  readonly kind: ChannelKind;
  readonly role: ChannelRole;
  readonly key: string;
  readonly rawKey: string;
  readonly moduleId: string;
  readonly file: string;
  readonly owner: string;
  readonly proc: string;
  readonly boundary: string;
  readonly method?: string;
}

export interface ChannelEdge {
  readonly kind: ChannelKind;
  readonly channelKey: string;
  readonly producer: ChannelEndpoint;
  readonly consumer: ChannelEndpoint;
}

export interface ChannelGraphResult {
  readonly program: IRProgram;
  readonly endpoints: readonly ChannelEndpoint[];
  readonly channelEdges: readonly ChannelEdge[];
  readonly addedLinkedEdges: number;
  readonly unmatchedProducers: readonly ChannelEndpoint[];
  readonly unmatchedConsumers: readonly ChannelEndpoint[];
}

export interface ChannelBlastRadiusOptions {
  readonly direction?: "impact" | "downstream" | "upstream" | "both";
  readonly includeStaticEdges?: boolean;
}

export interface ChannelBlastRadiusResult {
  readonly changedFiles: readonly string[];
  readonly impactedModules: readonly string[];
  readonly impactedFiles: readonly string[];
  readonly traversedEdges: readonly ChannelEdge[];
  readonly impactedChannels: readonly string[];
}

const HTTP_VERBS = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]);

const HTTP_CLIENT_RECEIVERS =
  /(?:^|\.)(?:client|httpClient|apiClient|restClient|axios|got|ky|superagent|requests|httpx|session|fetcher|agent|http)$/i;

const HTTP_SERVER_RECEIVERS =
  /(?:^|\.)(?:app|router|mux|server|fastify|hono|koa|express|echo|gin|fiber|chi|httpRouter|apiRouter|routes|bp|blueprint|v1|v2|group)$/i;

const HTTP_NON_ROUTE_RECEIVERS =
  /(?:^|\.)(?:header|headers|query|url|map|cache|store|config|env|fs|os|path|filepath|db|prisma|redis|reflect|object|storage|localStorage|sessionStorage|cookies|params|searchParams|document|window|process|console|flags|args|dict|set|settings|metadata|context|ctx|state|opts|options|props|attrs|fields)$/i;

const HTTP_CLIENT_EXPLICIT_METHODS = new Set([
  "fetch",
  "postjson",
  "postfile",
  "putjson",
  "patchjson",
  "deletejson",
  "getjson",
  "newrequest",
  "newrequestwithcontext",
  "dorequest",
]);

const HTTP_SERVER_EXPLICIT_METHODS = new Set([
  "handle",
  "handlefunc",
  "add_url_rule",
  "add_get",
  "add_post",
  "add_put",
  "add_delete",
  "add_patch",
  "route",
]);

const HTTP_VERB_METHODS = new Set([
  "get",
  "post",
  "put",
  "delete",
  "del",
  "patch",
  "head",
  "options",
  "all",
]);

const MQ_RECEIVERS =
  /(?:^|\.)(?:mqtt|amqp|rabbit|rabbitmq|kafka|nats|redis|pubsub|broker|queue|sqs|sns|channel|mq|producer|consumer|pulsar|zeromq|stomp|amqplib|bull|bullmq|celery|jetstream|connection)$/i;

const MQ_PRODUCER_METHODS = new Set([
  "publish",
  "produce",
  "enqueue",
  "sendtoqueue",
  "publishmessage",
  "sendmessage",
  "publishtopic",
]);

const MQ_CONSUMER_METHODS = new Set([
  "subscribe",
  "consume",
  "registerconsumer",
  "listenqueue",
  "onmessage",
  "subscribetopic",
]);

const EVENT_BUS_RECEIVERS =
  /(?:^|\.)(?:eventbus|events|emitter|bus|dispatcher|hub|signals|notifier|broker|channel|pubsub|hooks|mediator|orchestrator)$/i;

const EVENT_NON_BUS_RECEIVERS =
  /(?:^|\.)(?:process|window|document|req|request|res|response|stream|socket|ws|db|sqlite|sqldb|server|httpserver|child|rl|readline|stdin|stdout|stderr|fs|file|net|tls|http|https)$/i;

const LIFECYCLE_EVENTS = new Set([
  "error",
  "close",
  "end",
  "data",
  "open",
  "connect",
  "disconnect",
  "reconnect",
  "offline",
  "online",
  "sigint",
  "sigterm",
  "sighup",
  "sigusr1",
  "sigusr2",
  "exit",
  "beforeexit",
  "uncaughtexception",
  "unhandledrejection",
  "trace",
  "finish",
  "drain",
  "pipe",
  "unpipe",
  "abort",
  "aborted",
  "ready",
  "listening",
  "readable",
  "pause",
  "resume",
  "timeout",
  "warning",
  "message",
  "change",
  "upgrade",
  "connection",
  "request",
  "response",
  "click",
  "submit",
  "input",
  "keydown",
  "keyup",
  "load",
  "unload",
  "resize",
  "scroll",
  "focus",
  "blur",
  "stdout",
  "stderr",
  "spawn",
  "lookup",
  "secureconnect",
  "line",
]);

const DB_SQL_RECEIVERS =
  /(?:^|\.)(?:db|tx|conn|connection|pool|sqlite|sqldb|stmt|cursor|client|pg|mysql|knex|database|session|repo|repository|store|prisma|sql|sqlclient)$/i;

const DB_SQL_METHODS = new Set([
  "sql",
  "query",
  "queryrow",
  "querycontext",
  "queryrowcontext",
  "exec",
  "execcontext",
  "run",
  "all",
  "get",
  "prepare",
  "execute",
  "executemany",
  "raw",
  "$queryraw",
  "$executeraw",
  "queryraw",
  "executeraw",
]);

const ORM_WRITE_METHODS = new Set([
  "create",
  "createmany",
  "update",
  "updatemany",
  "upsert",
  "delete",
  "deletemany",
  "insert",
  "insertone",
  "insertmany",
  "updateone",
  "deleteone",
  "replaceone",
  "save",
  "remove",
  "bulkcreate",
  "destroy",
]);

const ORM_READ_METHODS = new Set([
  "findunique",
  "finduniqueorthrow",
  "findfirst",
  "findfirstorthrow",
  "findmany",
  "find",
  "findone",
  "findall",
  "findbypk",
  "findbyid",
  "count",
  "aggregate",
  "groupby",
  "exists",
  "select",
]);

const SQL_STOPWORDS = new Set([
  "select",
  "from",
  "where",
  "values",
  "set",
  "as",
  "on",
  "and",
  "or",
  "not",
  "in",
  "is",
  "null",
  "true",
  "false",
  "dual",
  "pragma_table_info",
  "sqlite_master",
  "sqlite_schema",
  "information_schema",
  "pg_catalog",
  "lateral",
  "unnest",
  "json_each",
  "excluded",
  "new",
  "old",
  "table",
  "index",
  "trigger",
  "view",
  "exists",
  "if",
  "into",
  "join",
  "left",
  "right",
  "inner",
  "outer",
  "cross",
  "order",
  "group",
  "limit",
  "offset",
  "having",
  "union",
  "all",
  "distinct",
  "case",
  "when",
  "then",
  "else",
  "end",
]);

const HTTP_RESPONSE_RECEIVERS = /^(?:res|resp|response|w|writer|httpRes)$/i;

/**
 * Split a comma-separated argument hint at top-level commas, preserving quoted
 * strings and nested parentheses, brackets, and braces.
 */
function splitTopLevelArgs(raw: string): readonly string[] {
  const out: string[] = [];
  let cur = "";
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote: string | null = null;
  let escaped = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (quote !== null) {
      cur += ch;
      if (ch === "\\" && quote !== "`") {
        escaped = true;
      } else if (ch === "\\" && quote === "`") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") depthParen++;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1);

    if (ch === "," && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      const trimmed = cur.trim();
      if (trimmed) out.push(trimmed);
      cur = "";
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim();
  if (tail) out.push(tail);
  return out;
}

/**
 * Split an expression at top-level `+` operators (string concatenation).
 */
function splitTopLevelPlus(raw: string): readonly string[] {
  const out: string[] = [];
  let cur = "";
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote: string | null = null;
  let escaped = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (quote !== null) {
      cur += ch;
      if (ch === "\\") {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(") depthParen++;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1);

    if (ch === "+" && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      const trimmed = cur.trim();
      if (trimmed) out.push(trimmed);
      cur = "";
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim();
  if (tail) out.push(tail);
  return out;
}

function unquoteLiteral(expr: string): string | null {
  const s = expr.trim();
  if (s.length < 2) return null;
  // Python f-string / raw string prefixes: f"...", r"...", b"..."
  let body = s;
  if (/^[fFrRbBuU]{1,2}["']/.test(body)) {
    body = body.replace(/^[fFrRbBuU]{1,2}/, "");
  }
  const first = body[0];
  const last = body[body.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === "`" && last === "`")) {
    return body.slice(1, -1);
  }
  return null;
}

function extractFirstStringArg(args: readonly IRExpr[], argHint: string): string | null {
  if (args.length > 0 && args[0]!.op === "lit" && typeof args[0]!.value === "string") {
    return args[0]!.value;
  }
  const parts = splitTopLevelArgs(argHint);
  if (parts.length > 0) {
    const lit = unquoteLiteral(parts[0]!);
    if (lit !== null) return lit;
  }
  return null;
}

function extractNamedStringProp(argHint: string, propNames: readonly string[]): string | null {
  for (const prop of propNames) {
    const re = new RegExp(`\\b${prop}\\s*:\\s*(?:"([^"\\\\]+)"|'([^'\\\\]+)'|\`([^\`\\\\]+)\`)`);
    const m = re.exec(argHint);
    if (m) {
      const val = m[1] ?? m[2] ?? m[3];
      if (val && !val.includes("${")) return val.trim();
    }
  }
  return null;
}

export interface NormalizedHttpRoute {
  readonly method: string;
  readonly path: string;
  readonly key: string;
}

/**
 * Normalize an HTTP route or client URL expression across Express, Go ServeMux/chi/gin,
 * FastAPI/Flask, fetch/axios/requests, string concatenations, template literals, and fmt.Sprintf.
 * Examples:
 *   "/api/users/:id"                          -> { method: "GET", path: "/api/users/:param", key: "GET /api/users/:param" }
 *   "POST /api/channels/{name}/posts"         -> { method: "POST", path: "/api/channels/:param/posts", key: "POST /api/channels/:param/posts" }
 *   `"/api/channels/" + ch + "/posts"`        -> { method: "POST", path: "/api/channels/:param/posts", key: "POST /api/channels/:param/posts" }
 *   `fmt.Sprintf("/api/posts/%d", postID)`    -> { method: "GET", path: "/api/posts/:param", key: "GET /api/posts/:param" }
 *   `` `${BASE_URL}/api/users/${id}` ``       -> { method: "GET", path: "/api/users/:param", key: "GET /api/users/:param" }
 */
export function normalizeHttpRoute(
  rawExpr: string,
  defaultMethod = "ANY",
): NormalizedHttpRoute | null {
  let expr = rawExpr.trim();
  if (!expr) return null;

  // Unwrap fmt.Sprintf("...", ...) / sprintf("...", ...) / util.format("...", ...)
  const sprintfMatch = /^(?:fmt\.Sprintf|sprintf|util\.format)\s*\(([\s\S]+)\)$/.exec(expr);
  if (sprintfMatch) {
    const innerArgs = splitTopLevelArgs(sprintfMatch[1]!);
    if (innerArgs.length > 0) {
      expr = innerArgs[0]!;
    }
  }

  // Reconstruct URL pattern across string concatenation (`"/api/a/" + id + "/b"`)
  const plusParts = splitTopLevelPlus(expr);
  let assembled = "";
  let sawLiteralSlash = false;

  for (let i = 0; i < plusParts.length; i++) {
    const part = plusParts[i]!;
    const unq = unquoteLiteral(part);
    if (unq !== null) {
      let piece = unq;
      // Strip leading `${BASE_URL}` or `{base_url}` prefix before first `/`
      piece = piece.replace(/^(?:\$\{[^}]+\}|\{[a-zA-Z_][a-zA-Z0-9_.]*\})(?=\/)/, "");
      if (piece.includes("/")) sawLiteralSlash = true;
      assembled += piece;
    } else {
      // Dynamic variable/expression in concatenation
      const nextUnq = i + 1 < plusParts.length ? unquoteLiteral(plusParts[i + 1]!) : null;
      if (i === 0 && nextUnq !== null && nextUnq.startsWith("/")) {
        // Base URL prefix like `baseUrl + "/api/users"`
        continue;
      }
      if (assembled.endsWith("/")) {
        assembled += ":param";
      } else if (nextUnq !== null && nextUnq.startsWith("/")) {
        assembled += ":param";
      }
    }
  }

  if (!sawLiteralSlash || !assembled) return null;

  let method = defaultMethod.toUpperCase();
  if (method === "DEL") method = "DELETE";
  if (method === "ALL" || method === "ROUTE" || method === "HANDLE" || method === "HANDLEFUNC") {
    method = "ANY";
  }

  let path = assembled.trim();

  // Extract Go 1.22 ServeMux style method prefix: "POST /api/git/push"
  const verbPrefix = /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+(\/\S*)$/i.exec(path);
  if (verbPrefix) {
    method = verbPrefix[1]!.toUpperCase();
    path = verbPrefix[2]!;
  }

  // Strip scheme + host (http://host:port/path or https://host/path)
  path = path.replace(/^https?:\/\/[^/\s]+/i, "");

  // Strip query string and fragment
  path = path.replace(/[?#][\s\S]*$/, "");

  // Must start with `/`
  if (!path.startsWith("/")) return null;

  // Replace template/printf/framework placeholders with `:param`
  path = path
    .replace(/\$\{[^}]+\}/g, ":param")
    .replace(/\{[^}]+\}/g, ":param")
    .replace(/<[^>]+>/g, ":param")
    .replace(/%[+#0-9.*]*[sdvfqvxXo]/g, ":param")
    .replace(/:([a-zA-Z_][a-zA-Z0-9_]*)\??/g, ":param");

  // Collapse multiple slashes and trim trailing slash (except root `/`)
  path = path.replace(/\/{2,}/g, "/");
  if (path.length > 1 && path.endsWith("/")) {
    path = path.slice(0, -1);
  }

  // Filter out non-route whitespace or invalid characters
  if (/\s/.test(path) || path.includes(";") || path.includes("(")) {
    return null;
  }

  // Reject bare `/:param` (too generic, e.g., `${base}/${file}`)
  if (path === "/:param") return null;

  return {
    method,
    path,
    key: `${method} ${path}`,
  };
}

function detectHttpMethodFromOptions(argsList: readonly string[], defaultMethod: string): string {
  if (argsList.length >= 2) {
    const m = extractNamedStringProp(argsList[1]!, ["method", "Method"]);
    if (m && HTTP_VERBS.has(m.toUpperCase())) {
      return m.toUpperCase();
    }
  }
  return defaultMethod;
}

function isServerHandlerArg(argsList: readonly string[]): boolean {
  for (let i = 1; i < argsList.length; i++) {
    const a = argsList[i]!;
    if (
      a.includes("=>") ||
      /\bfunction\b/.test(a) ||
      /\bfunc\s*\(/.test(a) ||
      /HandlerFunc/.test(a) ||
      /\.bind\s*\(/.test(a) ||
      /^\[.*\]$/.test(a)
    ) {
      return true;
    }
  }
  return false;
}

function extractHttpEndpoint(
  mod: IRModule,
  procName: string,
  receiver: string,
  method: string,
  args: readonly IRExpr[],
  argHint: string,
): ChannelEndpoint | null {
  const mLow = method.toLowerCase();
  if (receiver && HTTP_NON_ROUTE_RECEIVERS.test(receiver)) return null;

  const isExplicitClient = HTTP_CLIENT_EXPLICIT_METHODS.has(mLow);
  const isExplicitServer = HTTP_SERVER_EXPLICIT_METHODS.has(mLow);
  const isVerb = HTTP_VERB_METHODS.has(mLow);
  const isRequestMethod = mLow === "request" || mLow === "do";

  if (!isExplicitClient && !isExplicitServer && !isVerb && !isRequestMethod) {
    return null;
  }

  const argParts = splitTopLevelArgs(argHint);
  if (argParts.length === 0 && args.length === 0) return null;

  // Determine role (producer = HTTP client, consumer = HTTP server route)
  let role: ChannelRole | null = null;
  let defaultVerb = "ANY";
  let urlArgIdx = 0;

  if (mLow === "newrequest" || mLow === "newrequestwithcontext") {
    role = "producer";
    const verbIdx = mLow === "newrequestwithcontext" ? 1 : 0;
    urlArgIdx = verbIdx + 1;
    const vLit = argParts[verbIdx] ? unquoteLiteral(argParts[verbIdx]!) : null;
    if (vLit && HTTP_VERBS.has(vLit.toUpperCase())) {
      defaultVerb = vLit.toUpperCase();
    }
  } else if (mLow === "fetch") {
    role = "producer";
    defaultVerb = detectHttpMethodFromOptions(argParts, "GET");
  } else if (isExplicitClient) {
    role = "producer";
    if (mLow.startsWith("post")) defaultVerb = "POST";
    else if (mLow.startsWith("put")) defaultVerb = "PUT";
    else if (mLow.startsWith("patch")) defaultVerb = "PATCH";
    else if (mLow.startsWith("delete")) defaultVerb = "DELETE";
    else if (mLow.startsWith("get")) defaultVerb = "GET";
  } else if (isExplicitServer) {
    if (!receiver || HTTP_SERVER_RECEIVERS.test(receiver) || receiver === "http" || receiver.endsWith(".mux")) {
      role = "consumer";
      if (mLow.startsWith("add_")) {
        defaultVerb = mLow.slice(4).toUpperCase();
      }
    } else {
      return null;
    }
  } else if (isVerb) {
    defaultVerb = mLow === "del" ? "DELETE" : mLow === "all" ? "ANY" : mLow.toUpperCase();
    if (HTTP_SERVER_RECEIVERS.test(receiver)) {
      role = "consumer";
    } else if (HTTP_CLIENT_RECEIVERS.test(receiver)) {
      role = "producer";
    } else if (isServerHandlerArg(argParts)) {
      role = "consumer";
    } else {
      return null;
    }
  } else if (isRequestMethod) {
    if (HTTP_CLIENT_RECEIVERS.test(receiver)) {
      role = "producer";
      defaultVerb = detectHttpMethodFromOptions(argParts, "ANY");
    } else {
      return null;
    }
  }

  if (role === null) return null;

  const urlArg = args[urlArgIdx];
  const rawUrlExpr =
    argParts[urlArgIdx] ??
    (urlArg?.op === "lit" && typeof urlArg.value === "string"
      ? JSON.stringify(urlArg.value)
      : "");
  if (!rawUrlExpr) return null;

  const norm = normalizeHttpRoute(rawUrlExpr, defaultVerb);
  if (!norm) return null;

  // Reject bare root `/` for clients unless explicit, keep for server only when explicit
  if (norm.path === "/" && role === "producer") return null;

  const boundary = receiver ? `${receiver}.${method}` : method;
  return {
    kind: "http-route",
    role,
    key: norm.key,
    rawKey: rawUrlExpr,
    moduleId: moduleKey(mod),
    file: mod.file,
    owner: mod.owner,
    proc: procName,
    boundary,
    method: norm.method,
  };
}

function cleanSqlTableName(raw: string): string | null {
  const cleaned = raw
    .replace(/^[`"\[]+|[`"\]]+$/g, "")
    .split(".")
    .pop()
    ?.toLowerCase()
    .trim();
  if (!cleaned) return null;
  if (cleaned.length < 2) return null;
  if (SQL_STOPWORDS.has(cleaned)) return null;
  if (!/^[a-z_][a-z0-9_]*$/.test(cleaned)) return null;
  return cleaned;
}

function extractSqlTables(
  sqlText: string,
  tableNameFallback?: string,
): readonly { readonly table: string; readonly role: ChannelRole; readonly op: string }[] {
  let normalized = sqlText;
  if (tableNameFallback) {
    normalized = normalized
      .replace(/\$\{\s*(?:this|self)\.tablename\s*\}/gi, tableNameFallback)
      .replace(/\{\s*(?:this|self)\.tablename\s*\}/gi, tableNameFallback);
  }
  // Quick check: must contain at least one SQL DML keyword
  if (!/\b(?:SELECT|INSERT|UPDATE|DELETE|REPLACE|MERGE)\b/i.test(normalized)) {
    return [];
  }

  // Strip DDL-only prefix like `CREATE TABLE IF NOT EXISTS ...` or `CREATE TRIGGER ...`
  // Only skip if there is no DML statement outside CREATE TRIGGER/TABLE
  if (/^\s*(?:PRAGMA\b[^;]*;\s*)?CREATE\s+(?:TABLE|INDEX|VIEW|TRIGGER)\b/i.test(normalized)) {
    return [];
  }
  if (/^\s*(?:ALTER|DROP)\s+(?:TABLE|INDEX|VIEW|TRIGGER)\b/i.test(normalized)) {
    return [];
  }

  const out: Array<{ readonly table: string; readonly role: ChannelRole; readonly op: string }> = [];
  const seen = new Set<string>();
  const add = (rawTbl: string, role: ChannelRole, op: string): void => {
    const tbl = cleanSqlTableName(rawTbl);
    if (!tbl) return;
    const k = `${role}:${tbl}`;
    if (!seen.has(k)) {
      seen.add(k);
      out.push({ table: tbl, role, op });
    }
  };

  // Writers: INSERT INTO, REPLACE INTO, MERGE INTO, UPDATE ... SET, DELETE FROM
  const insertRe = /\b(?:INSERT(?:\s+OR\s+\w+)?|REPLACE|MERGE)\s+INTO\s+([`"\[]?[a-zA-Z_][a-zA-Z0-9_.]*[`"\]]?)/gi;
  for (const m of normalized.matchAll(insertRe)) {
    if (m[1]) add(m[1], "producer", "INSERT");
  }

  const updateRe = /\bUPDATE\s+(?:OR\s+\w+\s+)?([`"\[]?[a-zA-Z_][a-zA-Z0-9_.]*[`"\]]?)\s+(?:AS\s+\w+\s+)?SET\b/gi;
  for (const m of normalized.matchAll(updateRe)) {
    if (m[1]) add(m[1], "producer", "UPDATE");
  }

  const deleteTargets = new Set<number>();
  const deleteRe = /\bDELETE\s+FROM\s+([`"\[]?[a-zA-Z_][a-zA-Z0-9_.]*[`"\]]?)/gi;
  for (const m of normalized.matchAll(deleteRe)) {
    if (m[1]) {
      add(m[1], "producer", "DELETE");
      if (m.index !== undefined) {
        deleteTargets.add(m.index + m[0].toLowerCase().indexOf("from"));
      }
    }
  }

  // Readers: SELECT ... FROM / JOIN (excluding `DELETE FROM` matches)
  if (/\bSELECT\b/i.test(normalized)) {
    const fromRe = /\bFROM\s+([`"\[]?[a-zA-Z_][a-zA-Z0-9_.]*[`"\]]?)/gi;
    for (const m of normalized.matchAll(fromRe)) {
      if (m.index !== undefined && deleteTargets.has(m.index)) continue;
      if (m[1]) add(m[1], "consumer", "SELECT");
    }
    const joinRe = /\bJOIN\s+([`"\[]?[a-zA-Z_][a-zA-Z0-9_.]*[`"\]]?)/gi;
    for (const m of normalized.matchAll(joinRe)) {
      if (m[1]) add(m[1], "consumer", "JOIN");
    }
  }

  return out;
}

function extractDbEndpoints(
  mod: IRModule,
  procName: string,
  receiver: string,
  method: string,
  args: readonly IRExpr[],
  argHint: string,
): readonly ChannelEndpoint[] {
  const mLow = method.toLowerCase();
  const boundary = receiver ? `${receiver}.${method}` : method;
  const out: ChannelEndpoint[] = [];
  const tableFallback =
    typeof mod.initialState["tablename"] === "string"
      ? mod.initialState["tablename"]
      : typeof mod.initialState["tableName"] === "string"
        ? mod.initialState["tableName"]
        : undefined;

  // 1. Raw SQL in tagged templates or DB query/exec calls
  const looksLikeSqlCall =
    DB_SQL_METHODS.has(mLow) &&
    (mLow === "sql" ||
      !receiver ||
      DB_SQL_RECEIVERS.test(receiver) ||
      /\b(?:SELECT\b[\s\S]*\bFROM|INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i.test(argHint));

  if (looksLikeSqlCall) {
    const sqlCandidates: string[] = [];
    if (argHint) sqlCandidates.push(argHint);
    for (const a of args) {
      if (a.op === "lit" && typeof a.value === "string") {
        sqlCandidates.push(a.value);
      }
    }
    const combinedSql = sqlCandidates.join("\n");
    const tables = extractSqlTables(combinedSql, tableFallback);
    for (const t of tables) {
      out.push({
        kind: "db-table",
        role: t.role,
        key: `db:${t.table}`,
        rawKey: t.table,
        moduleId: moduleKey(mod),
        file: mod.file,
        owner: mod.owner,
        proc: procName,
        boundary,
        method: t.op,
      });
    }
    if (out.length > 0) return out;
  }

  // 2. Structural ORM pattern: `<client>.<table>.<ormOp>` (library-agnostic; works for any ORM client)
  const recvParts = receiver.replace(/^this\./, "").split(".");
  if (recvParts.length === 2) {
    const [clientRoot, rawTable] = recvParts;
    if (clientRoot && rawTable && !JS_BUILTIN_RECEIVERS.has(clientRoot)) {
      const tbl = cleanSqlTableName(rawTable);
      if (tbl) {
        const sem = classifyOperationSemantics(mLow, "db");
        if (ORM_WRITE_METHODS.has(mLow) || sem === "db_delete") {
          out.push({
            kind: "db-table",
            role: "producer",
            key: `db:${tbl}`,
            rawKey: rawTable,
            moduleId: moduleKey(mod),
            file: mod.file,
            owner: mod.owner,
            proc: procName,
            boundary,
            method: mLow.toUpperCase(),
          });
        } else if (ORM_READ_METHODS.has(mLow)) {
          out.push({
            kind: "db-table",
            role: "consumer",
            key: `db:${tbl}`,
            rawKey: rawTable,
            moduleId: moduleKey(mod),
            file: mod.file,
            owner: mod.owner,
            proc: procName,
            boundary,
            method: mLow.toUpperCase(),
          });
        }
      }
    }
  }

  return out;
}

function isValidTopicOrEventName(raw: string): boolean {
  const s = raw.trim();
  if (s.length < 2 || s.length > 128) return false;
  if (LIFECYCLE_EVENTS.has(s.toLowerCase())) return false;
  if (/\s/.test(s)) return false;
  if (s.includes("${")) return false;
  // Avoid URL paths being misclassified as topics/events unless MQTT topic (no leading `/`)
  if (s.startsWith("/")) return false;
  return /^[a-zA-Z0-9_.:/#+*@-]+$/.test(s);
}

function extractMqEndpoint(
  mod: IRModule,
  procName: string,
  receiver: string,
  method: string,
  args: readonly IRExpr[],
  argHint: string,
): ChannelEndpoint | null {
  const mLow = method.toLowerCase();
  if (HTTP_RESPONSE_RECEIVERS.test(receiver)) return null;
  if (EVENT_NON_BUS_RECEIVERS.test(receiver)) return null;

  const isProd = MQ_PRODUCER_METHODS.has(mLow);
  const isCons = MQ_CONSUMER_METHODS.has(mLow);
  if (!isProd && !isCons) return null;

  const isMqReceiver = MQ_RECEIVERS.test(receiver);
  const isExplicitMqMethod =
    mLow === "sendtoqueue" ||
    mLow === "consume" ||
    mLow === "produce" ||
    mLow === "publishtopic" ||
    mLow === "subscribetopic" ||
    mLow === "registerconsumer" ||
    mLow === "listenqueue";

  // If receiver is clearly an EventBus (not MQ broker), let EventBus extractor handle publish/subscribe
  if (!isMqReceiver && !isExplicitMqMethod) {
    if (EVENT_BUS_RECEIVERS.test(receiver)) return null;
    if (mLow !== "publish" && mLow !== "subscribe") return null;
  }

  const literal =
    extractFirstStringArg(args, argHint) ??
    extractNamedStringProp(argHint, ["topic", "queue", "routingKey", "channel", "subject", "exchange"]);
  if (!literal || !isValidTopicOrEventName(literal)) return null;

  const boundary = receiver ? `${receiver}.${method}` : method;
  return {
    kind: "mq-topic",
    role: isProd ? "producer" : "consumer",
    key: `mq:${literal.trim()}`,
    rawKey: literal,
    moduleId: moduleKey(mod),
    file: mod.file,
    owner: mod.owner,
    proc: procName,
    boundary,
    method: mLow,
  };
}

function extractEventBusEndpoint(
  mod: IRModule,
  procName: string,
  receiver: string,
  method: string,
  args: readonly IRExpr[],
  argHint: string,
): ChannelEndpoint | null {
  const mLow = method.toLowerCase();
  if (HTTP_RESPONSE_RECEIVERS.test(receiver)) return null;
  if (EVENT_NON_BUS_RECEIVERS.test(receiver)) return null;
  if (MQ_RECEIVERS.test(receiver)) return null;

  let role: ChannelRole | null = null;
  if (mLow === "emit" || mLow === "emitevent") {
    role = "producer";
  } else if ((mLow === "publish" || mLow === "dispatch") && EVENT_BUS_RECEIVERS.test(receiver)) {
    role = "producer";
  } else if (mLow === "on" || mLow === "once" || mLow === "addlistener" || mLow === "onevent") {
    role = "consumer";
  } else if ((mLow === "subscribe" || mLow === "listen") && EVENT_BUS_RECEIVERS.test(receiver)) {
    role = "consumer";
  }

  if (role === null) return null;

  const literal =
    extractFirstStringArg(args, argHint) ??
    (mLow === "dispatch" ? extractNamedStringProp(argHint, ["type", "event", "eventName"]) : null);
  if (!literal || !isValidTopicOrEventName(literal)) return null;

  const boundary = receiver ? `${receiver}.${method}` : method;
  return {
    kind: "event-bus",
    role,
    key: `event:${literal.trim()}`,
    rawKey: literal,
    moduleId: moduleKey(mod),
    file: mod.file,
    owner: mod.owner,
    proc: procName,
    boundary,
    method: mLow,
  };
}

const DOMAIN_EVENT_PUBLISH_METHODS = new Set([
  "record",
  "publish",
  "emit",
  "dispatch",
  "adddomainevent",
  "raise",
  "raiseevent",
]);

const DOMAIN_EVENT_SUBSCRIBER_PROCS = new Set([
  "subscribedto",
  "subscriptions",
  "listento",
  "listensto",
  "handles",
]);

function buildDomainEventCatalog(modules: readonly IRModule[]): ReadonlyMap<string, string> {
  const catalog = new Map<string, string>();
  for (const mod of modules) {
    if (mod.owner === "<module>") continue;
    const raw =
      mod.initialState["EVENT_NAME"] ??
      mod.initialState["eventName"] ??
      mod.initialState["TOPIC"] ??
      mod.initialState["topic"];
    if (typeof raw === "string" && isValidTopicOrEventName(raw)) {
      catalog.set(mod.owner, raw.trim());
    }
  }
  return catalog;
}

/**
 * Extract all static channel contract endpoints (MQ topics, HTTP routes, DB tables, EventBus events)
 * from a collection of BehaviorIR modules. Pure function, zero code execution.
 */
export function extractChannelContracts(modules: readonly IRModule[]): readonly ChannelEndpoint[] {
  const endpoints: ChannelEndpoint[] = [];
  const seen = new Set<string>();
  const eventCatalog = buildDomainEventCatalog(modules);

  const record = (ep: ChannelEndpoint): void => {
    const k = `${ep.kind}|${ep.role}|${ep.key}|${ep.moduleId}|${ep.proc}|${ep.boundary}`;
    if (!seen.has(k)) {
      seen.add(k);
      endpoints.push(ep);
    }
  };

  for (const mod of modules) {
    for (const [procName, proc] of Object.entries(mod.procs)) {
      // Typed DDD EventSubscriber pattern: `subscribedTo() { return [CourseCreatedDomainEvent]; }`
      if (eventCatalog.size > 0 && DOMAIN_EVENT_SUBSCRIBER_PROCS.has(procName.toLowerCase())) {
        for (const node of Object.values(proc.nodes)) {
          if (node.kind !== "exit_ok" || !node.value) continue;
          const candidates: string[] = [];
          if (node.value.op === "local") {
            candidates.push(node.value.name);
          } else if (node.value.op === "lit" && typeof node.value.value === "string") {
            const txt = node.value.value.trim();
            if (txt.startsWith("[")) {
              try {
                const parsed = JSON.parse(txt) as unknown;
                if (Array.isArray(parsed)) {
                  for (const item of parsed) {
                    if (typeof item === "string") candidates.push(item);
                  }
                }
              } catch {
                // ignore malformed JSON
              }
            } else {
              candidates.push(txt);
            }
          }
          for (const clsName of candidates) {
            const eventName = eventCatalog.get(clsName);
            if (eventName) {
              record({
                kind: "event-bus",
                role: "consumer",
                key: `event:${eventName}`,
                rawKey: clsName,
                moduleId: moduleKey(mod),
                file: mod.file,
                owner: mod.owner,
                proc: procName,
                boundary: `${mod.owner}.${procName}`,
                method: "subscribe",
              });
            }
          }
        }
      }

      for (const node of Object.values(proc.nodes)) {
        if (node.kind === "call_internal") {
          if (eventCatalog.size > 0 && DOMAIN_EVENT_PUBLISH_METHODS.has(node.proc.toLowerCase())) {
            for (const arg of node.args) {
              if (arg.op === "local") {
                const eventName = eventCatalog.get(arg.name);
                if (eventName) {
                  record({
                    kind: "event-bus",
                    role: "producer",
                    key: `event:${eventName}`,
                    rawKey: arg.name,
                    moduleId: moduleKey(mod),
                    file: mod.file,
                    owner: mod.owner,
                    proc: procName,
                    boundary: `this.${node.proc}`,
                    method: node.proc.toLowerCase(),
                  });
                }
              }
            }
          }
          continue;
        }
        if (node.kind !== "call_external") continue;
        const argHint = node.argHint ?? "";

        const httpEp = extractHttpEndpoint(mod, procName, node.receiver, node.method, node.args, argHint);
        if (httpEp) {
          record(httpEp);
          continue;
        }

        const dbEps = extractDbEndpoints(mod, procName, node.receiver, node.method, node.args, argHint);
        if (dbEps.length > 0) {
          for (const ep of dbEps) record(ep);
          continue;
        }

        const mqEp = extractMqEndpoint(mod, procName, node.receiver, node.method, node.args, argHint);
        if (mqEp) {
          record(mqEp);
          continue;
        }

        const evEp = extractEventBusEndpoint(mod, procName, node.receiver, node.method, node.args, argHint);
        if (evEp) {
          record(evEp);
          continue;
        }

        // Typed DDD EventPublisher pattern: `course.record(new CourseCreatedDomainEvent(...))`
        if (eventCatalog.size > 0 && DOMAIN_EVENT_PUBLISH_METHODS.has(node.method.toLowerCase())) {
          const matchedClasses = new Set<string>();
          for (const arg of node.args) {
            if (arg.op === "local" && eventCatalog.has(arg.name)) {
              matchedClasses.add(arg.name);
            }
          }
          if (argHint) {
            const newRe = /\bnew\s+([A-Z][A-Za-z0-9_]*)\b/g;
            for (const m of argHint.matchAll(newRe)) {
              if (m[1] && eventCatalog.has(m[1])) {
                matchedClasses.add(m[1]);
              }
            }
          }
          for (const clsName of matchedClasses) {
            const eventName = eventCatalog.get(clsName);
            if (eventName) {
              record({
                kind: "event-bus",
                role: "producer",
                key: `event:${eventName}`,
                rawKey: clsName,
                moduleId: moduleKey(mod),
                file: mod.file,
                owner: mod.owner,
                proc: procName,
                boundary: node.boundary,
                method: node.method.toLowerCase(),
              });
            }
          }
        }
      }
    }
  }

  return endpoints;
}

function httpRouteMatches(prod: ChannelEndpoint, cons: ChannelEndpoint): boolean {
  const pMethod = (prod.method ?? "ANY").toUpperCase();
  const cMethod = (cons.method ?? "ANY").toUpperCase();
  if (pMethod !== "ANY" && cMethod !== "ANY" && pMethod !== cMethod) {
    return false;
  }
  const pPath = prod.key.includes(" ") ? prod.key.slice(prod.key.indexOf(" ") + 1) : prod.key;
  const cPath = cons.key.includes(" ") ? cons.key.slice(cons.key.indexOf(" ") + 1) : cons.key;
  return pPath === cPath;
}

function topicPatternMatches(published: string, pattern: string): boolean {
  if (published === pattern) return true;
  // MQTT slash wildcards (`+` single level, `#` multi-level suffix)
  if (pattern.includes("/") || published.includes("/")) {
    const pubSegs = published.split("/");
    const patSegs = pattern.split("/");
    for (let i = 0; i < patSegs.length; i++) {
      const seg = patSegs[i]!;
      if (seg === "#") return true;
      if (i >= pubSegs.length) return false;
      if (seg !== "+" && seg !== "*" && seg !== pubSegs[i]) return false;
    }
    return pubSegs.length === patSegs.length;
  }
  // AMQP dot wildcards (`*` single word, `#` zero or more words)
  if (pattern.includes(".") || published.includes(".")) {
    const pubSegs = published.split(".");
    const patSegs = pattern.split(".");
    for (let i = 0; i < patSegs.length; i++) {
      const seg = patSegs[i]!;
      if (seg === "#") return true;
      if (i >= pubSegs.length) return false;
      if (seg !== "*" && seg !== pubSegs[i]) return false;
    }
    return pubSegs.length === patSegs.length;
  }
  return false;
}

function endpointsMatch(prod: ChannelEndpoint, cons: ChannelEndpoint): boolean {
  if (prod.kind !== cons.kind) return false;
  if (prod.moduleId === cons.moduleId) return false;
  if (prod.kind === "http-route") {
    return httpRouteMatches(prod, cons);
  }
  if (prod.kind === "mq-topic") {
    const pTopic = prod.key.startsWith("mq:") ? prod.key.slice(3) : prod.key;
    const cTopic = cons.key.startsWith("mq:") ? cons.key.slice(3) : cons.key;
    return topicPatternMatches(pTopic, cTopic);
  }
  return prod.key === cons.key;
}

/**
 * Link cross-module producer/consumer channel contracts onto a static IRProgram.
 * Connects:
 *   - MQ topics (exact + MQTT/AMQP wildcard matching)
 *   - HTTP routes (normalized method + path across server & client conventions)
 *   - DB tables (writer -> reader across modules)
 *   - EventBus events (emit/publish/dispatch -> on/once/subscribe)
 * Returns an augmented IRProgram with new LinkedEdges plus unmatched producers/consumers.
 */
export function linkChannelGraph(program: IRProgram): ChannelGraphResult {
  const modules = [...program.modules.values()];
  const endpoints = extractChannelContracts(modules);

  const producersByKind = new Map<ChannelKind, ChannelEndpoint[]>();
  const consumersByKind = new Map<ChannelKind, ChannelEndpoint[]>();
  for (const ep of endpoints) {
    const bucketMap = ep.role === "producer" ? producersByKind : consumersByKind;
    const list = bucketMap.get(ep.kind) ?? [];
    list.push(ep);
    bucketMap.set(ep.kind, list);
  }

  const channelEdges: ChannelEdge[] = [];
  const seenChannelEdge = new Set<string>();
  const matchedProducers = new Set<ChannelEndpoint>();
  const matchedConsumers = new Set<ChannelEndpoint>();

  const kinds: readonly ChannelKind[] = ["mq-topic", "http-route", "db-table", "event-bus"];
  for (const kind of kinds) {
    const prods = producersByKind.get(kind) ?? [];
    const conss = consumersByKind.get(kind) ?? [];
    for (const p of prods) {
      for (const c of conss) {
        if (!endpointsMatch(p, c)) continue;
        const channelKey = kind === "http-route" ? (c.method === "ANY" ? p.key : c.key) : p.key;
        const edgeKey = `${kind}|${channelKey}|${p.moduleId}|${p.proc}|${c.moduleId}|${c.proc}`;
        if (!seenChannelEdge.has(edgeKey)) {
          seenChannelEdge.add(edgeKey);
          channelEdges.push({ kind, channelKey, producer: p, consumer: c });
        }
        matchedProducers.add(p);
        matchedConsumers.add(c);
      }
    }
  }

  const edges: LinkedEdge[] = [...program.edges];
  const seenLinked = new Set<string>(
    edges.map((e) => `${e.callerModuleId}|${e.receiver}|${e.targetModuleId}`),
  );
  let addedLinkedEdges = 0;

  for (const ce of channelEdges) {
    const receiver = `channel:${ce.kind}:${ce.channelKey}`;
    const k = `${ce.producer.moduleId}|${receiver}|${ce.consumer.moduleId}`;
    if (!seenLinked.has(k)) {
      seenLinked.add(k);
      edges.push({
        callerModuleId: ce.producer.moduleId,
        receiver,
        targetModuleId: ce.consumer.moduleId,
        reason: "runtime-trace",
      });
      addedLinkedEdges++;
    }
  }

  const augmentedProgram: IRProgram = {
    modules: program.modules,
    edges,
    resolveCallee: program.resolveCallee,
  };

  const unmatchedProducers = endpoints.filter(
    (ep) => ep.role === "producer" && !matchedProducers.has(ep),
  );
  const unmatchedConsumers = endpoints.filter(
    (ep) => ep.role === "consumer" && !matchedConsumers.has(ep),
  );

  return {
    program: augmentedProgram,
    endpoints,
    channelEdges,
    addedLinkedEdges,
    unmatchedProducers,
    unmatchedConsumers,
  };
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function fileMatchesChanged(file: string, changedNorm: readonly string[]): boolean {
  const f = normalizePath(file);
  return changedNorm.some((c) => f === c || f.endsWith("/" + c) || c.endsWith("/" + f));
}

/**
 * Compute cross-module blast radius across channel contracts starting from `changedFiles`.
 * Default `"impact"` direction propagates:
 *   - forward (`producer -> consumer`) for mq-topic, db-table, and event-bus
 *   - bidirectional (`client <-> server`) for http-route
 */
export function channelBlastRadius(
  result: ChannelGraphResult,
  changedFiles: readonly string[],
  options: ChannelBlastRadiusOptions = {},
): ChannelBlastRadiusResult {
  const direction = options.direction ?? "impact";
  const includeStaticEdges = options.includeStaticEdges ?? false;
  const changedNorm = changedFiles.map(normalizePath);

  const impactedModules = new Set<string>();
  const queue: string[] = [];

  for (const [modId, mod] of result.program.modules.entries()) {
    if (fileMatchesChanged(mod.file, changedNorm)) {
      impactedModules.add(modId);
      queue.push(modId);
    }
  }

  const traversedEdges: ChannelEdge[] = [];
  const seenTraversed = new Set<string>();
  const impactedChannels = new Set<string>();

  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const ce of result.channelEdges) {
      const canForward =
        direction === "impact" || direction === "downstream" || direction === "both";
      const canBackward =
        direction === "upstream" ||
        direction === "both" ||
        (direction === "impact" && ce.kind === "http-route");

      let nextMod: string | null = null;
      if (canForward && ce.producer.moduleId === cur) {
        nextMod = ce.consumer.moduleId;
      } else if (canBackward && ce.consumer.moduleId === cur) {
        nextMod = ce.producer.moduleId;
      }
      if (nextMod !== null) {
        const ek = `${ce.kind}|${ce.channelKey}|${ce.producer.moduleId}|${ce.producer.proc}|${ce.consumer.moduleId}|${ce.consumer.proc}`;
        if (!seenTraversed.has(ek)) {
          seenTraversed.add(ek);
          traversedEdges.push(ce);
        }
        impactedChannels.add(`${ce.kind}:${ce.channelKey}`);
        if (!impactedModules.has(nextMod)) {
          impactedModules.add(nextMod);
          queue.push(nextMod);
        }
      }
    }

    if (includeStaticEdges) {
      for (const se of result.program.edges) {
        if (se.receiver.startsWith("channel:")) continue;
        if (se.targetModuleId === cur && !impactedModules.has(se.callerModuleId)) {
          impactedModules.add(se.callerModuleId);
          queue.push(se.callerModuleId);
        }
      }
    }
  }

  const impactedFiles = new Set<string>();
  for (const modId of impactedModules) {
    const mod = result.program.modules.get(modId);
    if (mod) impactedFiles.add(mod.file);
  }

  return {
    changedFiles: [...changedNorm].sort(),
    impactedModules: [...impactedModules].sort(),
    impactedFiles: [...impactedFiles].sort(),
    traversedEdges,
    impactedChannels: [...impactedChannels].sort(),
  };
}
