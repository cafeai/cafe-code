// Self-contained documents can use local controls, scripts and embedded data.
// The host chooses the frame's origin and permissions separately.
export const INLINE_DOCUMENT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
