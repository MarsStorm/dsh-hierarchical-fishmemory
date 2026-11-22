// 模块图自检：**插件整份加载得起来吗**。
//
// ── 为什么需要（2026-11-22 的真事故）──
//
// 1.41.0 我把 `src/core/feelings.mjs` 当成新文件整个写掉了 —— 它从 1.9.0 起
// 就在那儿，里面有一个 `peekFeelings`（面板顶上"最后写了什么"那一行）在用。
// 新文件没有这个导出，于是 `src/host/index.mjs` 第 130 行那句 import 直接
// 让**整份插件加载失败**：侧边栏没了、设置页没了、工具全没了。
//
// 而那一刻我的 645 条测试**全绿**。因为：
//   · `node --check` 只查语法，不查 import 能不能解析；
//   · `test/selfcheck.test.mjs` 只查"叫了名字没 import"，不查"import 的名字存在"；
//   · `test/feelings.test.mjs` 只 import 它自己用到的那几个名字 —— 我写的新文件
//     自己当然自洽。
//
// 也就是：**我把一个已经被测试覆盖的模块覆盖掉了，测试却还绿着。**
// 这就是我自己记过的「测试通过 ≠ 它在测那件事」，第三次。
//
// 所以这条测试只做一件事，但做到底：**把 src 下每个模块都真的 import 一遍，
// 并且核对每一句 `import { … } from './x.mjs'` 里的名字，x 真的导出。**
// 这一条红了，就是"插件根本起不来"，不该有任何别的解释。

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = new URL('..', import.meta.url).pathname;
const SRC = join(ROOT, 'src');

/** 浏览器那一份（`src/client/`）不在这里 import —— 它要 DOM 与 JSX 编译，由 build-client --check 管。 */
const SERVER_DIRS = ['core', 'host', 'soul'];

/** 这个目录下哪些文件是浏览器那一份，import 不起来（它们摸 window）。 */
const BROWSER_ONLY = new Set([join(SRC, 'soul', 'client.js')]);
const FILE_RE = /\.(mjs|js)$/;

async function loadAcorn() {
  const tried = [];
  for (const base of [import.meta.url, join(ROOT, 'package.json')]) {
    try {
      const req = createRequire(base);
      const path = req.resolve('acorn');
      tried.push(path);
      return await import(path);
    } catch {
      /* 换下一个兜底 */
    }
  }
  const fallback = '/opt/dshapp/runtime/node_modules/acorn/dist/acorn.js';
  tried.push(fallback);
  return import(pathToFileURL(fallback).href);
}

/** 收集服务端要真的能跑的所有文件。 */
function serverFiles() {
  const out = [];
  for (const dir of SERVER_DIRS) {
    let names;
    try {
      names = readdirSync(join(SRC, dir));
    } catch {
      continue;
    }
    for (const name of names) {
      const full = join(SRC, dir, name);
      if (FILE_RE.test(name) && !BROWSER_ONLY.has(full)) out.push(full);
    }
  }
  return out;
}

/** 从一份源码里取出所有相对 import 声明。 */
function relativeImports(acorn, source) {
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const found = [];
  for (const node of ast.body) {
    if (node.type !== 'ImportDeclaration') continue;
    const spec = node.source.value;
    if (!spec.startsWith('.')) continue;
    const wanted = [];
    for (const s of node.specifiers) {
      if (s.type === 'ImportNamespaceSpecifier') {
        // `import * as x` 不需要列举名字，整份都在。
        continue;
      }
      if (s.type === 'ImportDefaultSpecifier') {
        // 只认 default —— 名字是调用方自己起的，不核对导出名。
        wanted.push('default');
        continue;
      }
      wanted.push(s.imported.name ?? s.imported.value);
    }
    found.push({ spec, wanted });
  }
  return found;
}

test('src 下每个服务端模块都真的 import 得起来', async () => {
  const files = serverFiles();
  assert.ok(files.length > 40, `扫到的模块太少（${files.length}），目录可能变了`);

  const broken = [];
  for (const file of files) {
    try {
      await import(pathToFileURL(file).href);
    } catch (err) {
      broken.push(`${relative(ROOT, file)} → ${err.message}`);
    }
  }
  assert.deepEqual(broken, [], `这些模块加载不起来（插件会整份失踪）：\n${broken.join('\n')}`);
});

test('每个 `import { a, b } from \'./x.mjs\'` 里的名字，x 真的有导出', async () => {
  const acorn = await loadAcorn();
  const missing = [];

  for (const file of serverFiles()) {
    const source = readFileSync(file, 'utf8');
    let decls;
    try {
      decls = relativeImports(acorn, source);
    } catch (err) {
      missing.push(`${relative(ROOT, file)} → 解析失败：${err.message}`);
      continue;
    }
    for (const decl of decls) {
      const target = join(file, '..', decl.spec);
      // 只有带 `{ … }` 的才需要核对；`import './x.mjs'` 只要副作用。
      if (decl.wanted.length === 0) continue;
      let mod;
      try {
        mod = await import(pathToFileURL(target).href);
      } catch (err) {
        missing.push(`${relative(ROOT, file)} → ${decl.spec} 本身加载失败：${err.message}`);
        continue;
      }
      const absent = decl.wanted.filter((name) => name !== 'default' && !(name in mod));
      if (absent.length > 0) {
        missing.push(
          `${relative(ROOT, file)} → ${decl.spec} 没有导出 ${absent.join(' / ')}`,
        );
      }
    }
  }

  assert.deepEqual(missing, [], `这些模块图对不上（插件起不来）：\n${missing.join('\n')}`);
});

test('两个 cordis 入口都导出 name / inject / apply', async () => {
  // cordis 的插件写法是具名导出，不是默认导出 —— 这条一开始写错了，
  // 于是它红了。留着这个教训：断言之前先看清导出长什么样。
  for (const entry of ['src/host/index.mjs', 'src/soul/index.js']) {
    const mod = await import(pathToFileURL(join(ROOT, entry)).href);
    assert.equal(typeof mod.name, 'string', `${entry} 没写 name`);
    assert.ok(Array.isArray(mod.inject), `${entry} 的 inject 不是数组`);
    assert.equal(typeof mod.apply, 'function', `${entry} 没有 apply`);
  }
});

test('浏览器那一份被明确排除，排除名单里的文件真的存在', () => {
  // 排除是手写的，写错一个名字就等于"看起来在检查、其实没检查"，
  // 所以名单里的每一项都要真的落在盘上。
  for (const file of BROWSER_ONLY) {
    assert.ok(readFileSync(file, 'utf8').length > 0, `${file} 不存在或读不到`);
  }
});