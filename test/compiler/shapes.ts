import type { i32 } from "@0xp/panio/hal";

export interface Point {
  x: i32;
  y: i32;
}

export const LIMITS = { low: 2, high: 5 };

export function add(a: Point, b: Point): Point {
  return { y: a.y + b.y, x: a.x + b.x };
}
