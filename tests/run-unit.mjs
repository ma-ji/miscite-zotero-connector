import { readdirSync, rmSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";

const rootDir = resolve(import.meta.dirname, "..");
const testsDir = join(rootDir, "tests");
const outDir = join(rootDir, ".scaffold", "test-build");

const testFiles = readdirSync(testsDir)
  .filter((name) => name.endsWith(".test.ts"))
  .sort()
  .map((name) => join(testsDir, name));

if (testFiles.length === 0) {
  console.error("No *.test.ts files found in tests/");
  process.exit(1);
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: testFiles,
  outdir: outDir,
  outExtension: { ".js": ".mjs" },
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  sourcemap: "inline",
});

const builtFiles = readdirSync(outDir)
  .filter((name) => name.endsWith(".test.mjs"))
  .sort()
  .map((name) => join(outDir, name));

const result = spawnSync(process.execPath, ["--test", ...builtFiles], {
  cwd: rootDir,
  stdio: "inherit",
});

process.exit(result.status ?? 1);
