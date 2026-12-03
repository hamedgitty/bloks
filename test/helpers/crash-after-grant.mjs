// Test-only preload: the server dies the moment config.json first holds
// an approved key-file grant for hearing, before it can answer anyone,
// the way a crash or a power cut would end it right after the save.
// Armed by the file BLOKS_TEST_CRASH_AFTER_GRANT names, and disarmed by
// removing it before dying, so the next start runs normally.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const arm = process.env.BLOKS_TEST_CRASH_AFTER_GRANT;
if (arm) {
  const rename = fs.renameSync;
  fs.renameSync = function renameSync(from, to) {
    const result = rename.call(this, from, to);
    if (String(to).endsWith("config.json") && fs.existsSync(arm)) {
      let granted = false;
      try {
        granted = JSON.parse(fs.readFileSync(to, "utf8"))?.speech?.hearingKey?.source === "path";
      } catch {
        /* not a config this hook knows */
      }
      if (granted) {
        fs.rmSync(arm, { force: true });
        process.kill(process.pid, "SIGKILL");
      }
    }
    return result;
  };
  syncBuiltinESMExports();
}
