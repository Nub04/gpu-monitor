// SHA-256 of each bundled helper, bin/<rid>/gpumon.exe, by rid (win-x64, win-arm64), in
// lowercase hex. The extension runs a bundled helper only when its hash is listed here
// and matches the file. In git this table is empty: a build from source carries no
// helper and builds one on the machine instead. A release build rewrites this file with
// scripts/write-helper-hashes.js before it compiles.
export const HELPER_SHA256: Readonly<Record<string, string>> = {};
