// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

import type { OpSemanticKind } from "../effect-capability-graph.ts";
import { Err, Ok, type Result } from "../result.ts";

export type IRScalar = boolean | number | string | null;

export type IRValue =
  | { readonly kind: "unit" }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "record"; readonly fields: Readonly<Record<string, IRValue>> }
  | { readonly kind: "list"; readonly items: readonly IRValue[] }
  | { readonly kind: "variant"; readonly tag: string; readonly payload: IRValue }
  | { readonly kind: "unknown"; readonly hint?: string };

export const vUnit = (): IRValue => ({ kind: "unit" });
export const vBool = (value: boolean): IRValue => ({ kind: "bool", value });
export const vNum = (value: number): IRValue => ({ kind: "number", value });
export const vStr = (value: string): IRValue => ({ kind: "string", value });
export const vRec = (fields: Readonly<Record<string, IRValue>>): IRValue => ({
  kind: "record",
  fields,
});
export const vList = (items: readonly IRValue[]): IRValue => ({ kind: "list", items });
export const vVariant = (tag: string, payload: IRValue = vUnit()): IRValue => ({
  kind: "variant",
  tag,
  payload,
});
export const vUnknown = (hint?: string): IRValue =>
  hint === undefined ? { kind: "unknown" } : { kind: "unknown", hint };

export type IRType =
  | { readonly kind: "unit" }
  | { readonly kind: "bool" }
  | { readonly kind: "number" }
  | { readonly kind: "string" }
  | { readonly kind: "literal"; readonly value: boolean | number | string }
  | { readonly kind: "record"; readonly fields: Readonly<Record<string, IRType>> }
  | { readonly kind: "list"; readonly item: IRType }
  | { readonly kind: "sum"; readonly variants: Readonly<Record<string, IRType>> }
  | { readonly kind: "ref"; readonly name: string };

export const tUnit = (): IRType => ({ kind: "unit" });
export const tBool = (): IRType => ({ kind: "bool" });
export const tNum = (): IRType => ({ kind: "number" });
export const tStr = (): IRType => ({ kind: "string" });
export const tLit = (value: boolean | number | string): IRType => ({ kind: "literal", value });
export const tRec = (fields: Readonly<Record<string, IRType>>): IRType => ({
  kind: "record",
  fields,
});
export const tList = (item: IRType): IRType => ({ kind: "list", item });
export const tSum = (variants: Readonly<Record<string, IRType>>): IRType => ({
  kind: "sum",
  variants,
});
export const tRef = (name: string): IRType => ({ kind: "ref", name });

export type TypeRegistry = Readonly<Record<string, IRType>>;

export type TypeCheckError =
  | { readonly kind: "UnknownTypeRef"; readonly name: string; readonly path: string }
  | { readonly kind: "TypeMismatch"; readonly expected: string; readonly actual: string; readonly path: string }
  | { readonly kind: "MissingField"; readonly field: string; readonly path: string }
  | { readonly kind: "UnknownVariant"; readonly tag: string; readonly allowed: readonly string[]; readonly path: string };

export type ValidateValue = (
  value: IRValue,
  type: IRType,
  registry?: TypeRegistry,
  path?: string,
) => Result<TypeCheckError, true>;

export const validateValue: ValidateValue = (value, type, registry = {}, path = "$") => {
  if (type.kind === "ref") {
    const resolved = registry[type.name];
    if (!resolved) {
      return Err({ kind: "UnknownTypeRef", name: type.name, path });
    }
    return validateValue(value, resolved, registry, path);
  }
  if (value.kind === "unknown") {
    return Ok(true);
  }
  switch (type.kind) {
    case "unit":
      return value.kind === "unit"
        ? Ok(true)
        : Err({ kind: "TypeMismatch", expected: "unit", actual: value.kind, path });
    case "bool":
      return value.kind === "bool"
        ? Ok(true)
        : Err({ kind: "TypeMismatch", expected: "bool", actual: value.kind, path });
    case "number":
      return value.kind === "number"
        ? Ok(true)
        : Err({ kind: "TypeMismatch", expected: "number", actual: value.kind, path });
    case "string":
      return value.kind === "string"
        ? Ok(true)
        : Err({ kind: "TypeMismatch", expected: "string", actual: value.kind, path });
    case "literal": {
      if (typeof type.value === "boolean" && value.kind === "bool" && value.value === type.value) {
        return Ok(true);
      }
      if (typeof type.value === "number" && value.kind === "number" && value.value === type.value) {
        return Ok(true);
      }
      if (typeof type.value === "string" && value.kind === "string" && value.value === type.value) {
        return Ok(true);
      }
      return Err({
        kind: "TypeMismatch",
        expected: `literal(${String(type.value)})`,
        actual: serializeValue(value),
        path,
      });
    }
    case "list": {
      if (value.kind !== "list") {
        return Err({ kind: "TypeMismatch", expected: "list", actual: value.kind, path });
      }
      for (let i = 0; i < value.items.length; i++) {
        const item = value.items[i];
        if (!item) continue;
        const checked = validateValue(item, type.item, registry, `${path}[${i}]`);
        if (checked.tag === "Err") return checked;
      }
      return Ok(true);
    }
    case "record": {
      if (value.kind !== "record") {
        return Err({ kind: "TypeMismatch", expected: "record", actual: value.kind, path });
      }
      for (const [field, fieldType] of Object.entries(type.fields)) {
        const fieldValue = value.fields[field];
        if (!fieldValue) {
          return Err({ kind: "MissingField", field, path });
        }
        const checked = validateValue(fieldValue, fieldType, registry, `${path}.${field}`);
        if (checked.tag === "Err") return checked;
      }
      return Ok(true);
    }
    case "sum": {
      if (value.kind !== "variant") {
        return Err({ kind: "TypeMismatch", expected: "variant", actual: value.kind, path });
      }
      const payloadType = type.variants[value.tag];
      if (!payloadType) {
        return Err({
          kind: "UnknownVariant",
          tag: value.tag,
          allowed: Object.keys(type.variants).sort(),
          path,
        });
      }
      return validateValue(value.payload, payloadType, registry, `${path}<${value.tag}>`);
    }
  }
};

import type { BuiltinEffectCategory, EffectCategory } from "../behavior-ir-v3/effect-kinds.ts";

export type { BuiltinEffectCategory, EffectCategory };

export type Multiplicity = "once" | "loop" | "loop_seq" | "loop_par" | "retry_loop";

export interface EffectPort {
  readonly id: string;
  readonly category: EffectCategory;
  readonly requestType: IRType;
  readonly okType: IRType;
  readonly faultType: IRType;
}

export type PortRegistry = Readonly<Record<string, EffectPort>>;

export type AlgebraExtensionError =
  | { readonly kind: "PortAlreadyExists"; readonly portId: string }
  | { readonly kind: "TypeAlreadyExists"; readonly typeName: string };

export type ExtendPortRegistry = (
  base: PortRegistry,
  extension: PortRegistry,
) => Result<AlgebraExtensionError, PortRegistry>;

export const extendPortRegistry: ExtendPortRegistry = (base, extension) => {
  for (const portId of Object.keys(extension)) {
    if (base[portId] !== undefined) {
      return Err({ kind: "PortAlreadyExists", portId });
    }
  }
  return Ok({ ...base, ...extension });
};

export type ExtendTypeRegistry = (
  base: TypeRegistry,
  extension: TypeRegistry,
) => Result<AlgebraExtensionError, TypeRegistry>;

export const extendTypeRegistry: ExtendTypeRegistry = (base, extension) => {
  for (const typeName of Object.keys(extension)) {
    if (base[typeName] !== undefined) {
      return Err({ kind: "TypeAlreadyExists", typeName });
    }
  }
  return Ok({ ...base, ...extension });
};

export interface EffectCall {
  readonly portId: string;
  readonly operation: string;
  readonly payload: IRValue;
  readonly semantics?: OpSemanticKind;
}

export type EffectOutcome =
  | { readonly tag: "Ok"; readonly value: IRValue }
  | { readonly tag: "Fault"; readonly fault: IRValue };

export interface TypeChange {
  readonly typeName: string;
  readonly kind: "added" | "removed" | "variant_added" | "variant_removed" | "field_added" | "field_removed" | "changed";
  readonly detail: string;
}

export type DiffTypeRegistries = (prev: TypeRegistry, next: TypeRegistry) => readonly TypeChange[];

export const diffTypeRegistries: DiffTypeRegistries = (prev, next) => {
  const changes: TypeChange[] = [];
  const names = Array.from(new Set([...Object.keys(prev), ...Object.keys(next)])).sort();
  for (const name of names) {
    const a = prev[name];
    const b = next[name];
    if (!a && b) {
      changes.push({ typeName: name, kind: "added", detail: b.kind });
      continue;
    }
    if (a && !b) {
      changes.push({ typeName: name, kind: "removed", detail: a.kind });
      continue;
    }
    if (!a || !b) continue;
    if (a.kind === "sum" && b.kind === "sum") {
      const prevTags = new Set(Object.keys(a.variants));
      const nextTags = new Set(Object.keys(b.variants));
      for (const tag of Array.from(nextTags).sort()) {
        if (!prevTags.has(tag)) {
          changes.push({ typeName: name, kind: "variant_added", detail: tag });
        }
      }
      for (const tag of Array.from(prevTags).sort()) {
        if (!nextTags.has(tag)) {
          changes.push({ typeName: name, kind: "variant_removed", detail: tag });
        }
      }
    } else if (a.kind === "record" && b.kind === "record") {
      const prevFields = new Set(Object.keys(a.fields));
      const nextFields = new Set(Object.keys(b.fields));
      for (const field of Array.from(nextFields).sort()) {
        if (!prevFields.has(field)) {
          changes.push({ typeName: name, kind: "field_added", detail: field });
        }
      }
      for (const field of Array.from(prevFields).sort()) {
        if (!nextFields.has(field)) {
          changes.push({ typeName: name, kind: "field_removed", detail: field });
        }
      }
    } else if (serializeType(a) !== serializeType(b)) {
      changes.push({ typeName: name, kind: "changed", detail: `${a.kind} -> ${b.kind}` });
    }
  }
  return changes;
};

export const serializeValue = (value: IRValue): string => {
  switch (value.kind) {
    case "unit":
      return "()";
    case "bool":
      return value.value ? "true" : "false";
    case "number":
      return String(value.value);
    case "string":
      return JSON.stringify(value.value);
    case "unknown":
      return value.hint ? `unknown(${value.hint})` : "unknown";
    case "list":
      return `[${value.items.map(serializeValue).join(",")}]`;
    case "record": {
      const keys = Object.keys(value.fields).sort();
      return `{${keys.map((k) => `${k}:${serializeValue(value.fields[k] ?? vUnit())}`).join(",")}}`;
    }
    case "variant":
      return value.payload.kind === "unit"
        ? `${value.tag}`
        : `${value.tag}(${serializeValue(value.payload)})`;
  }
};

export const serializeType = (type: IRType): string => {
  switch (type.kind) {
    case "unit":
    case "bool":
    case "number":
    case "string":
      return type.kind;
    case "literal":
      return `lit(${JSON.stringify(type.value)})`;
    case "ref":
      return `ref(${type.name})`;
    case "list":
      return `list<${serializeType(type.item)}>`;
    case "record": {
      const keys = Object.keys(type.fields).sort();
      return `{${keys.map((k) => `${k}:${serializeType(type.fields[k] ?? tUnit())}`).join(",")}}`;
    }
    case "sum": {
      const keys = Object.keys(type.variants).sort();
      return keys.map((k) => `${k}(${serializeType(type.variants[k] ?? tUnit())})`).join("|");
    }
  }
};
