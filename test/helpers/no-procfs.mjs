// A server that cannot tell the path a file was really opened at, as on
// macOS and Windows, wherever the test itself runs (server/keys-file.ts,
// keyFilesReadable).
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const existsSync = fs.existsSync;
fs.existsSync = (path) => (String(path) === "/proc/self/fd" ? false : existsSync(path));
syncBuiltinESMExports();
