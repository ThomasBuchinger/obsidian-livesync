/**
 * A zero-copy typed-array view of a binary source.
 *
 * The crypto API types of this Node version do not accept `Buffer` directly —
 * `Buffer` is not assignable to the typed-array views the crypto signatures
 * expect — while copying large bodies would be wasteful. The view shares the
 * source's memory, so hashing, concatenation, and comparison stay
 * allocation-free.
 */
export function binaryView(source: { readonly buffer: ArrayBufferLike; readonly byteOffset: number; readonly byteLength: number }): Uint8Array {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
}
