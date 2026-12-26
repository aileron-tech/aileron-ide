// Copyright (c) 2026 Aileron Technologies SAS
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Aileron-Commercial

export type Result<E, T> =
  | { readonly tag: "Ok"; readonly value: T }
  | { readonly tag: "Err"; readonly error: E };

export const Ok = <E, T>(value: T): Result<E, T> => ({
  tag: "Ok",
  value,
});

export const Err = <E, T>(error: E): Result<E, T> => ({
  tag: "Err",
  error,
});

export const isOk = <E, T>(
  result: Result<E, T>,
): result is Extract<Result<E, T>, { readonly tag: "Ok" }> => result.tag === "Ok";

export const isErr = <E, T>(
  result: Result<E, T>,
): result is Extract<Result<E, T>, { readonly tag: "Err" }> => result.tag === "Err";

export const map = <E, T, U>(
  result: Result<E, T>,
  fn: (value: T) => U,
): Result<E, U> => (result.tag === "Ok" ? Ok(fn(result.value)) : result);

export const flatMap = <E, T, U>(
  result: Result<E, T>,
  fn: (value: T) => Result<E, U>,
): Result<E, U> => (result.tag === "Ok" ? fn(result.value) : result);

export const unwrapOr = <E, T>(result: Result<E, T>, fallback: T): T =>
  result.tag === "Ok" ? result.value : fallback;
