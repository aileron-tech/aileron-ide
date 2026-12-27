// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

// Runtime only. Source discovery and lowering belong to the IDE.
export * from "./algebra.ts";
export * from "./free-monad.ts";
export * from "./handler-registry.ts";
export * from "./control.ts";
export { runFree, runFreePaths, type TraceStep, type EffectHandler, type ScopedEffectHandler } from "./twin-handler.ts";
