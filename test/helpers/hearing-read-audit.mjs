// Test child only: notes each time one synthetic candidate file is opened
// or read. Asking whether it is there, whose it is and when it changed is
// not noted: that is what the owner is shown.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const watched = process.env.BLOKS_TEST_HEARING_WATCH;
const audit = process.env.BLOKS_TEST_HEARING_AUDIT;
if (watched && audit) {
  for (const name of ["openSync", "open", "readFileSync", "readFile", "createReadStream", "copyFileSync"]) {
    const original = fs[name];
    fs[name] = function (path, ...args) {
      if (String(path) === watched) fs.appendFileSync(audit, `${name}\n`);
      return original.call(fs, path, ...args);
    };
  }
  syncBuiltinESMExports();
}
