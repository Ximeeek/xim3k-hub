export const checkpointFileCount = (files: string) => files.trim() ? files.trim().split(/\r?\n/).length : 0;

export function patchTone(line: string) {
  if (line.startsWith('+++ ') || line.startsWith('--- ')) return;
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'remove';
}
