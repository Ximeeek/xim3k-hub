import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

const files = new Set(execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean));
let count = 0;
for (const file of files) {
  if (!file.endsWith('.md')) continue;
  const markdown = readFileSync(file, 'utf8');
  for (const [, href] of markdown.matchAll(/\]\(([^\s)]+)\)/g)) {
    if (/^(?:[a-z]+:|\/\/)/i.test(href)) continue;
    const [path, fragment] = decodeURIComponent(href).split('#');
    const target = path ? posix.join(posix.dirname(file), path) : file;
    count++;
    if (!files.has(target)) {
      console.error(file, 'missing file', href);
      process.exitCode = 1;
    } else if (fragment && target.endsWith('.md')) {
      const headings = readFileSync(target, 'utf8').matchAll(/^#+\s+(.+)$/gm);
      const anchors = Array.from(headings, ([, title]) =>
        title.trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-'));
      if (!anchors.includes(fragment)) {
        console.error(file, 'missing heading', href);
        process.exitCode = 1;
      }
    }
  }
}
console.log('Relative Markdown links checked:', count);
