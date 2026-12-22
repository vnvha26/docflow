const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

export function partialJsonString(content: string, key: string): string | null {
  const match = new RegExp(`"${key}"\\s*:\\s*"`).exec(content);
  if (!match) return null;
  let index = match.index + match[0].length;
  let value = '';
  while (index < content.length) {
    const char = content[index];
    if (char === '"') return value;
    if (char !== '\\') {
      value += char;
      index++;
      continue;
    }
    const code = content[index + 1];
    if (code === undefined) return value;
    if (code === 'u') {
      const hex = content.slice(index + 2, index + 6);
      if (hex.length < 4) return value;
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return value;
      value += String.fromCharCode(parseInt(hex, 16));
      index += 6;
      continue;
    }
    value += ESCAPES[code] ?? code;
    index += 2;
  }
  return value;
}
