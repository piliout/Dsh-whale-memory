// test/run.mjs —— 跑 test/*.mjs 下全部自测（按文件名排序、顺序执行、任一失败即退出非 0）。
// 用法：npm test（等价于 node test/run.mjs）
import { readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const files = readdirSync(here)
  .filter((f) => f.endsWith('.mjs') && f !== 'run.mjs')
  .sort();

let failed = 0;
for (const f of files) {
  console.log(`>>> ${f}`);
  try {
    execFileSync(process.execPath, [path.join(here, f)], { stdio: 'inherit' });
  } catch {
    failed += 1;
  }
}
console.log(failed ? `\n${failed} 个测试文件失败` : `\n全部 ${files.length} 个测试文件通过`);
process.exit(failed ? 1 : 0);
