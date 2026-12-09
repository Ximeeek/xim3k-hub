/** Two letters for the project chip: initials of the first two words, else the first two characters. */
export function projectInitials(name: string): string {
  const words = name.split(/[\s_\-./\\]+/).filter(Boolean);
  const letters = words.length > 1 ? words[0]![0]! + words[1]![0]! : (words[0] ?? "").slice(0, 2);
  return (letters || "?").toUpperCase();
}

/** Stable accent hue for a project's chip. */
export const projectHue = (name: string) => [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
