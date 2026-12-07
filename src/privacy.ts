/** Display only. Keep the original absolute path for launchers and clipboard exports. */
export function displayLocalPath(value: string): string {
  return value
    .replace(/[A-Z]:[\\/]+Users[\\/]+[^\\/\r\n"<>]+/gi, "%USERPROFILE%")
    .replace(/\/(?:Users|home)\/[^/\r\n"<>]+/g, "~");
}
