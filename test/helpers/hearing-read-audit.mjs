// Test child only: count access to one synthetic candidate path.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const watched = process.env.BLOKS_TEST_HEARING_WATCH;
const audit = process.env.BLOKS_TEST_HEARING_AUDIT;
if (watched && audit) {
  for (const name of ["openSync", "statSync", "realpathSync"]) {
    const original = fs[name];
    const replacement = function (path, ...args) {
      if (String(path) === watched) fs.appendFileSync(audit, `${name}\n`);
      return original.call(fs, path, ...args);
    };
    if (original.native) replacement.native = original.native;
    fs[name] = replacement;
  }
  syncBuiltinESMExports();
}
