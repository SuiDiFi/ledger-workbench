#!/usr/bin/env node
/**
 * 语法检查 —— 提交 PR 前与 CI 中都会运行：node ci/check-syntax.js
 * - 所有 .js 文件整体编译检查（server.js、assets/ 等；ci/ 目录只查 ci/browser/ 里的浏览器检查脚本）
 * - 每个页面 HTML 里的内联 <script> 块逐块编译检查（不执行）
 * - deploy/*.sh 用 bash -n 检查（本机没有 bash 时跳过并提示）
 * 约 1 秒；有任何一处语法错误即以非 0 退出。
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const SKIP_DIRS = new Set([".git", "node_modules", "data", "ci", ".github"]);
let bad = 0;
let blocks = 0;

function checkCode(name, code) {
  blocks++;
  try { new vm.Script(code, { filename: name }); }
  catch (e) {
    // 顶层有 await 等写法时，包一层 async 再试
    try { new vm.Script("(async () => {\n" + code + "\n})()", { filename: name }); }
    catch (e2) { bad++; console.log("FAIL " + name + " :: " + e2.message); }
  }
}

function walk(dir, out) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    if (f.isDirectory()) { if (!SKIP_DIRS.has(f.name)) walk(path.join(dir, f.name), out); continue; }
    out.push(path.join(dir, f.name));
  }
  return out;
}

for (const file of walk(ROOT, [])) {
  const rel = path.relative(ROOT, file).split(path.sep).join("/");
  if (/\.(js|mjs|cjs)$/.test(rel)) { checkCode(rel, fs.readFileSync(file, "utf8")); continue; }
  if (!/\.html$/i.test(rel)) continue;
  const s = fs.readFileSync(file, "utf8");
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  let n = 0;
  while ((m = re.exec(s))) {
    const attrs = m[1] || "";
    if (/\bsrc\s*=/.test(attrs) || /\btype\s*=\s*["']?(application\/|importmap|module)/i.test(attrs)) continue;
    n++;
    checkCode(rel + "#" + n, m[2]);
  }
  console.log("ok   " + rel + " (" + n + " inline scripts)");
}

// 浏览器检查脚本也查（ci/ 目录里其余的是检查脚本本身，不在上面那一遍里）
const browserDir = path.join(ROOT, "ci", "browser");
if (fs.existsSync(browserDir)) {
  for (const f of fs.readdirSync(browserDir).sort()) {
    if (!/\.js$/.test(f)) continue;
    const rel = "ci/browser/" + f;
    checkCode(rel, fs.readFileSync(path.join(browserDir, f), "utf8"));
  }
}

const shDir = path.join(ROOT, "deploy");
if (fs.existsSync(shDir)) {
  const sh = spawnSync("bash", ["-c", 'for f in deploy/*.sh; do bash -n "$f" || exit 1; done; echo ok'], { cwd: ROOT, encoding: "utf8" });
  if (sh.error) console.log("skip deploy/*.sh (本机没有 bash，CI 上会检查)");
  else if (sh.status !== 0) { bad++; console.log("FAIL deploy/*.sh :: " + String(sh.stderr || "").trim().slice(0, 300)); }
  else console.log("ok   deploy/*.sh (bash -n)");
}

console.log(bad ? "SYNTAX_FAIL " + bad + "/" + blocks : "SYNTAX_OK " + blocks + " blocks");
process.exit(bad ? 1 : 0);
