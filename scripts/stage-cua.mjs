// Stages computer use for the packaged Mac app: the cua-driver SDK the
// main process imports, and the cua-driver program it starts as a child.
//
// The packaged app ships no node_modules (electron-builder.yml says why),
// and this is the one exception that cannot be bundled into a single file
// the way electron-updater is: the SDK finds its native library by
// resolving a per-platform npm package at runtime, then loads a .node
// addon and a .dylib from beside it. So it gets a small, real
// node_modules of its own, copied here and shipped in Resources, outside
// the asar where a native library can actually be opened.
//
// The Mac build is universal, and the SDK picks its platform package by
// process.arch, so an Intel Mac asks for darwin-x64 and Apple silicon for
// darwin-arm64. Up to 0.73 both packages held the same universal binaries;
// since 0.82 each holds its own chip's alone. Either way one real copy
// ships, with the two chips' binaries joined into universal ones, and the
// other name is a relative symlink to it. Joined rather than shipped side
// by side, because the builder makes an app per chip and then merges them,
// and it refuses a one-chip binary that is the same in both. Whichever
// package pnpm skipped on this machine comes from the registry at the same
// version, checked against pnpm-lock.yaml.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const OUT = "stage/cua/node_modules";
const ROOT = "@trycua/cua-driver";
const PLATFORMS = ["darwin-arm64", "darwin-x64"];

rmSync("stage/cua", { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

/** The package's own folder, found the way Node's resolver walks up
 * node_modules, then followed through pnpm's symlinks to the real one.
 * Not require.resolve: these packages' exports maps hide package.json. */
function packageDir(name, fromDir) {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name, "package.json");
    if (existsSync(candidate)) return realpathSync(dirname(candidate));
    if (dirname(dir) === dir) throw new Error(`[stage-cua] cannot find ${name} from ${fromDir}`);
  }
}

const copied = new Set();
function stage(name, fromDir) {
  if (copied.has(name)) return;
  copied.add(name);
  const dir = packageDir(name, fromDir);
  cpSync(dir, join(OUT, name), { recursive: true, dereference: true });
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  for (const dep of Object.keys(manifest.dependencies ?? {})) stage(dep, dir);
}

stage(ROOT, process.cwd());
const version = JSON.parse(readFileSync(join(OUT, ROOT, "package.json"), "utf8")).version;

/** Puts one platform's package at `target`: the installed one, or the same
 * version from the registry where pnpm skipped it as another chip's. */
function platformPackage(name, target) {
  let installed;
  try {
    installed = packageDir(name, packageDir(ROOT, process.cwd()));
  } catch {
    // not installed on this machine's architecture
  }
  if (installed) return cpSync(installed, target, { recursive: true, dereference: true });
  const scratch = mkdtempSync(join(tmpdir(), "stage-cua-"));
  try {
    const tarball = execFileSync("npm", ["pack", `${name}@${version}`, "--silent", "--pack-destination", scratch], {
      encoding: "utf8",
    }).trim().split("\n").pop();
    const archive = join(scratch, tarball);
    const lock = readFileSync("pnpm-lock.yaml", "utf8");
    const locked = lock.split(`'${name}@${version}':`)[1]?.match(/^\s+resolution: \{integrity: (sha512-[^}]+)\}/)?.[1];
    const actual = `sha512-${createHash("sha512").update(readFileSync(archive)).digest("base64")}`;
    if (actual !== locked) throw new Error(`[stage-cua] ${tarball} is ${actual}, not the ${locked} in pnpm-lock.yaml`);
    mkdirSync(target, { recursive: true });
    execFileSync("tar", ["-xzf", archive, "-C", target, "--strip-components=1"]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const archsOf = (file) => execFileSync("lipo", ["-archs", file], { encoding: "utf8" }).trim().split(/\s+/);
const isUniversal = (file) => ["x86_64", "arm64"].every((arch) => archsOf(file).includes(arch));

const [REAL, ...ALIASES] = PLATFORMS;
const realTarget = join(OUT, `${ROOT}-${REAL}`);
platformPackage(`${ROOT}-${REAL}`, realTarget);
const natives = (dir) => readdirSync(dir).filter((name) => /\.(node|dylib)$/.test(name)).sort();
if (!natives(realTarget).every((name) => isUniversal(join(realTarget, name)))) {
  const other = "stage/cua/other-chip";
  platformPackage(`${ROOT}-${ALIASES[0]}`, other);
  if (natives(other).join() !== natives(realTarget).join()) {
    throw new Error(`[stage-cua] the two chips' packages differ: ${natives(realTarget)} and ${natives(other)}`);
  }
  for (const name of natives(realTarget)) {
    const joined = join(other, `${name}.joined`);
    execFileSync("lipo", ["-create", join(realTarget, name), join(other, name), "-output", joined]);
    cpSync(joined, join(realTarget, name));
  }
  rmSync("stage/cua/other-chip", { recursive: true, force: true });
}
for (const name of natives(realTarget)) {
  if (!isUniversal(join(realTarget, name))) {
    throw new Error(`[stage-cua] ${name} is not universal (${archsOf(join(realTarget, name)).join(" ")})`);
  }
}
for (const alias of ALIASES) symlinkSync(`${ROOT.split("/")[1]}-${REAL}`, join(OUT, `${ROOT}-${alias}`));

for (const triple of PLATFORMS) {
  const lib = join(OUT, `${ROOT}-${triple}`, "libcua_driver_sdk.dylib");
  if (!existsSync(lib)) throw new Error(`[stage-cua] missing ${lib}`);
}
// ── the program ────────────────────────────────────────────────────────
// The SDK does not carry the daemon. electron/cua.mjs starts it from
// Resources/cua-driver as a direct child, which is what makes macOS
// attribute its Accessibility and Screen Recording grants to Bloks. It
// comes from upstream's own release at the SDK's exact version, since the
// two speak one protocol over the socket, and its checksum is pinned here
// so a replaced download fails the build instead of shipping. A new SDK
// version fails here too, until its checksum is added.
const BINARY_SHA256 = {
  "0.37.0": "7d491f67f54be5f3b380ffd85c64b242eaefd05dad6df78012cde227c95aee2a",
  "0.38.0": "2bb8dc4a7e69185ffd04c4a9c0eab590bd2c54b72c2c1be13ab675be4f487732",
  "0.73.7": "5a20e20d1decb87a411edbc9bacc5da3496761abd09033a50fba56fe5876c9b9",
  "0.82.1": "f9338e9e0e5899f9b979a8e8df51c1f641ef2fdf0ee73fb7f420821c58713434",
  "0.84.0": "fa45c90ef9b708ead7067df9355f41fa88bac322962d3e034ffadcded5108829",
};
const BINARY_OUT = "stage/cua-driver";
rmSync(BINARY_OUT, { force: true });
const pinned = BINARY_SHA256[version];
if (!pinned) throw new Error(`[stage-cua] no pinned checksum for the cua-driver ${version} binary`);
const asset = `cua-driver-rs-${version}-darwin-universal-binary.tar.gz`;
const url = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${version}/${asset}`;
const scratch = mkdtempSync(join(tmpdir(), "stage-cua-bin-"));
try {
  const archive = join(scratch, asset);
  execFileSync("curl", ["-fsSL", "--retry", "3", "-o", archive, url]);
  const actual = createHash("sha256").update(readFileSync(archive)).digest("hex");
  if (actual !== pinned) throw new Error(`[stage-cua] ${asset} checksum ${actual} does not match the pinned ${pinned}`);
  execFileSync("tar", ["-xzf", archive, "-C", scratch]);
  const find = (dir) =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? find(full) : name === "cua-driver" ? [full] : [];
    });
  const [binary] = find(scratch);
  if (!binary) throw new Error(`[stage-cua] ${asset} has no cua-driver in it`);
  cpSync(binary, BINARY_OUT);
  chmodSync(BINARY_OUT, 0o755);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
// MIT asks for its notice to travel with the program, so it ships beside it.
execFileSync("curl", [
  "-fsSL",
  "--retry",
  "3",
  "-o",
  "stage/cua-driver-LICENSE.md",
  `https://raw.githubusercontent.com/trycua/cua/cua-driver-rs-v${version}/LICENSE.md`,
]);
if (!/MIT License/.test(readFileSync("stage/cua-driver-LICENSE.md", "utf8"))) {
  throw new Error("[stage-cua] the cua-driver licence did not download as expected");
}
if (!isUniversal(BINARY_OUT)) {
  throw new Error(`[stage-cua] the cua-driver binary is not universal (${archsOf(BINARY_OUT).join(" ")})`);
}

console.log(`[stage-cua] ${ROOT}@${version} staged with ${[...copied].length} packages and ${PLATFORMS.join(", ")}, and the cua-driver binary`);
