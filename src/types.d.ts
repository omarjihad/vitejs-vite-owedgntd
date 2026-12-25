declare module "*.wasm" { const m: WebAssembly.Module; export default m; }
declare module "bidi-js" { const f: () => { getEmbeddingLevels(t: string, d?: "ltr" | "rtl"): { levels: Uint8Array } }; export default f; }
