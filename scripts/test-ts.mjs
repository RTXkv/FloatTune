// 前端纯函数的单测运行器（零新增依赖）：
// 用 vite 自带的 esbuild 把 src 下的 *.test.ts 打成 ESM，交给 Node 内置测试器执行。
// 用法：node scripts/test-ts.mjs
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

/** 递归列出目录下指定后缀的文件。不使用 fs.globSync——那是 Node 22 才有的 API，CI 用的是 Node 20 */
function listFiles(dir, suffix, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) listFiles(p, suffix, out);
    else if (name.endsWith(suffix)) out.push(p);
  }
  return out;
}

const entries = listFiles("src", ".test.ts");
if (entries.length === 0) {
  console.error("没有找到测试文件（src/**/*.test.ts）");
  process.exit(1);
}

const outDir = mkdtempSync(join(tmpdir(), "floatune-ts-tests-"));
try {
  await build({
    entryPoints: entries,
    outdir: outDir,
    bundle: true,
    // 每个入口输出为 <basename>.mjs，Node 会按 ESM 解析
    format: "esm",
    platform: "node",
    target: "node20",
    outExtension: { ".js": ".mjs" },
    logLevel: "warning",
  });
  const tests = listFiles(outDir, ".test.mjs");
  const run = spawnSync(process.execPath, ["--test", ...tests], { stdio: "inherit" });
  process.exitCode = run.status ?? 1;
} finally {
  rmSync(outDir, { recursive: true, force: true });
}
