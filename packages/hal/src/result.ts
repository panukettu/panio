import type { Err, Ok, Result } from "./types.ts";

export function ok<T>(value: T): Ok<T> {
  return { ok: true, value };
}

export function err<E>(error: E): Err<E> {
  return { ok: false, error };
}

export function isOk<T>(result: Result<T, unknown>): result is Ok<T> {
  return result.ok;
}

export function isErr<E>(result: Result<unknown, E>): result is Err<E> {
  return !result.ok;
}
