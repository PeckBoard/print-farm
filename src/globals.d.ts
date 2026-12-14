// Globals the component runtime provides (the SDK's QuickJS prelude and the
// engine): `crypto` only inside calls, never at module top level.
declare const crypto: {
  randomUUID(): string;
  getRandomValues<T extends Uint8Array>(array: T): T;
};
declare const TextEncoder: { new (): { encode(input?: string): Uint8Array } };
declare const TextDecoder: { new (label?: string, options?: { fatal?: boolean }): { decode(input?: Uint8Array): string } };
