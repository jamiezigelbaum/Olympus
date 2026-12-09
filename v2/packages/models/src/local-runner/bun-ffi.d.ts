// Minimal ambient declarations for Bun's built-in FFI module (used by embed-helper.ts).

declare module 'bun:ffi' {
  export type Pointer = number;
  export const FFIType: {
    readonly bool: number;
    readonly i32: number;
    readonly u64: number;
    readonly ptr: number;
    readonly void: number;
  };
  export interface FFIFunction {
    readonly args: readonly number[];
    readonly returns: number;
  }
  export function ptr(value: ArrayBufferView | ArrayBuffer): Pointer;
  export function toArrayBuffer(pointer: Pointer, offset?: number, length?: number): ArrayBuffer;
  export function dlopen<T extends Record<string, FFIFunction>>(
    path: string,
    symbols: T,
  ): {
    readonly symbols: { readonly [K in keyof T]: (...args: readonly unknown[]) => unknown };
    close(): void;
  };
}
