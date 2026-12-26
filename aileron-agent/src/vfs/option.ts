// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

export type Option<T> =
  | { readonly tag: "Some"; readonly value: T }
  | { readonly tag: "None" };

export const Some = <T>(value: T): Option<T> => ({
  tag: "Some",
  value,
});

export const None = <T>(): Option<T> => ({
  tag: "None",
});

export const isSome = <T>(
  option: Option<T>,
): option is Extract<Option<T>, { readonly tag: "Some" }> => option.tag === "Some";

export const isNone = <T>(
  option: Option<T>,
): option is Extract<Option<T>, { readonly tag: "None" }> => option.tag === "None";

export const mapOption = <T, U>(
  option: Option<T>,
  fn: (value: T) => U,
): Option<U> => (option.tag === "Some" ? Some(fn(option.value)) : option);

export const unwrapOptionOr = <T>(option: Option<T>, fallback: T): T =>
  option.tag === "Some" ? option.value : fallback;
