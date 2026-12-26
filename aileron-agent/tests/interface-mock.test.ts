import { test, expect } from "bun:test";
import { probeFunctions, project } from "../src/quickjs-preview.ts";
import { mockForExport } from "../src/interface-mock.ts";

const source = `export interface Port<K,V> { get(key: K):V|undefined; set(key: K,value: V):void }
export type Directory=Port<string,string>
export function query(db:Directory){
 const cold=db.get("a");
 db.set("a","Ada");
 const before=db.get("a");
 db.set("a","Bruce");
 return [cold,before,db.get("b"),db.get("a")];
}`;
/* REQ-ARCH-P1: exercise a generic map using only the interface and the user's function. */
test("creates separate cold and warm stores, observes writes, overwrites and key isolation", async () => {
  const probes = await probeFunctions(["item.ts"], new Map(), () => source);
  expect(probes.map((p) => p.value)).toEqual([
    [null, "Ada", null, "Bruce"],
    ["example", "Ada", "example", "Bruce"],
  ]);
  expect(probes[0]?.calls).toEqual(["get", "set", "get", "set", "get", "get"]);
  const graph = project(["item.ts"], () => source);
  const direct = mockForExport(graph, "item.ts", "Directory");
  expect(direct).toBeDefined();
  expect(mockForExport(graph, "item.ts", "query", 0)).toEqual(direct);
});
/* REQ-ARCH-P1: typed method pairs must agree on keys and values. */
test("declines ambiguous and incompatible ports", () => {
  const graph = project(
    ["lib.ts"],
    () => `export interface Bad { get(k:string):number|undefined; set(k:number,v:string): void }
 export interface Unknown { call(v:number):Promise<number> }
 export interface Overloaded { f(n:number):string; f(s:string):string }`,
  );
  for (const name of ["Bad", "Unknown", "Overloaded", "Missing"])
    expect(mockForExport(graph, "lib.ts", name)).toBeUndefined();
});
/* REQ-ARCH-P1: a working test double cannot mask a broken default dependency. */
test("tries the real default as well as an injected port without an LLM request", async () => {
  const code = `interface Port { get(k:string):string|undefined;set(k:string,v:string):void }
 export function fetchItem(k:string,db:Port|undefined=undefined){
   if(!db)throw Error("missing default");return db.get(k)??"missing"
 }`;
  const probes = await probeFunctions(["x.ts"], new Map(), () => code);
  expect(probes.map((p) => p.status)).toContain("threw");
  expect(probes.filter((p) => p.status === "returned").map((p) => p.value)).toEqual(["missing", "example"]);
});
