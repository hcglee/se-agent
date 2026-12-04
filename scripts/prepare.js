// prepare 钩子守卫：npm 对 file:/本地路径依赖打包时会执行本包的 prepare，但不会安装
// 本包的 devDependencies——直接跑 tsc 会报 "Cannot find type definition file for 'node'"。
// 策略：有 tsc（正常开发/git 安装，npm 会为 git 依赖安装 devDeps）→ 构建；
// 无 tsc 但 dist 已存在 → 跳过；两者皆无 → 给出可操作的报错指引。
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const hasTsc = existsSync("node_modules/typescript/bin/tsc");
const hasDist = existsSync("dist/index.js");

if (hasTsc) {
  const r = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.build.json"], {
    stdio: "inherit",
  });
  process.exit(r.status ?? 1);
}

if (hasDist) {
  console.log("[se-agent] 未安装构建依赖但 dist/ 已存在，跳过 prepare 构建。");
  process.exit(0);
}

console.error(
  "[se-agent] 缺少构建产物 dist/ 且未安装构建依赖（typescript）。\n" +
    "file:/源码方式引用本框架时，请先在本框架目录执行 `npm install`（构建出 dist/），\n" +
    "再安装你的工程；或改用 npm 发布包 / git 依赖（npm 会自动安装 devDeps 并构建）。",
);
process.exit(1);
