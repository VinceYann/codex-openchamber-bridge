// Sanitize at persistence and presentation boundaries only.
const secrets = new Set();
export function remember(token) {
  if (token) secrets.add(token);
}

export function redact(value) {
  if (typeof value !== 'string') return value;
  for (const secret of secrets) value = value.replaceAll(secret, '[REDACTED]');
  return value
    .replace(/oc_client_desktop_[\w-]+/g, '[REDACTED]')
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 [REDACTED]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(/((?:[\w-]{0,64}(?:token|password|passwd|secret|api[-_]?key)|authorization|密码|令牌)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|(?:Bearer |Basic )?[^\s,;&}]+)/gi, '$1[REDACTED]');
}

export function safeJSON(data, indent) {
  return JSON.stringify(data, (key, value) => {
    if (/(?:token|password|passwd|secret|api[-_]?key|authorization)$/i.test(key)) return '[REDACTED]';
    return redact(value);
  }, indent);
}
