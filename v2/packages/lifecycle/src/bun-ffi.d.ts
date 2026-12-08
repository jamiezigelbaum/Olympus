declare module 'bun:ffi' {
  export interface FfiLibrary<T extends Record<string, (...args: never[]) => unknown>> {
    readonly symbols: T;
    close(): void;
  }

  export function dlopen<T extends Record<string, (...args: never[]) => unknown>>(
    path: string,
    symbols: {
      readonly [K in keyof T]: {
        readonly args: readonly string[];
        readonly returns: string;
      };
    },
  ): FfiLibrary<T>;
}
