/**
 * Keeping secrets out of text that leaves the app or is kept for long: passwords, codes and keys become `***`.
 * Used by the memory and history tools (`maskSecrets`) and by the error log (`maskLog`), on the host and in the page.
 */

/** A long random-looking string; a full commit hash, plain hex, is not one. */
const random = (blob: string) => blob.length >= 32 && !/^[0-9a-f]+$/i.test(blob) && /[a-z]/.test(blob) && /[A-Z]/.test(blob) && /[0-9]/.test(blob)

/** A value after a word for a secret, and tokens of a known shape. */
function maskNamed(text: string): string {
  return text
    // The value runs to the next space or punctuation mark (「密码是 x，验证码：y」 is two).
    .replace(/((?:密码|口令|验证码|动态码|password|passwd|passcode|pwd|token|api[\s_-]?key|secret|私钥|cookie)\s*(?:是|为|[:：=])\s*)[^\s，。；、！？,;!?）)」'"]{4,}/gi, '$1***')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abpr]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)?)/g, '***')
}

export function maskSecrets(text: string): string {
  return maskNamed(text).replace(/[A-Za-z0-9+/_=-]{32,}/g, blob => (random(blob) ? '***' : blob))
}

/**
 * A log's text, safe to hand to someone else: what `maskSecrets` takes out, the forms keys have in logs
 * (JSON and printed objects, request headers, addresses, a service quoting the key it refused), the colour
 * codes, and the Windows or Unix account name in paths.
 */
export function maskLog(text: string): string {
  const masked = text
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/(["']?)([\w-]*(?:token|password|passwd|secret|api[_-]?key|authorization|cookie))\1(\s*[:=]\s*)(["'])(?:\\.|(?!\4)[^\\\r\n])*\4/gi, '$1$2$1$3$4***$4')
    .replace(/\b(authorization\s*[:=]\s*)(?!["'])[^\r\n,}]+/gi, '$1***')
    .replace(/\b(Bearer\s+)[\w.~+/=-]{6,}/gi, '$1***')
    .replace(/(:\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1***@')
    .replace(/([?&](?:key|sig|signature|[\w-]*token|[\w-]*secret)=)[^&#\s"'）)]+/gi, '$1***')
    .replace(/(api[\s_-]?key[^:：\r\n]{0,30}[:：]\s*)[^\s"'，。]{6,}/gi, '$1***')
    .replace(/\b[0-9a-f]{32}\.[A-Za-z0-9]{8,}\b/gi, '***')
  return maskNamed(masked)
    // A path written with slashes (C:/Users/…) is not a random string: each of its names is looked at by itself.
    .replace(/([A-Za-z]:(?=\/))?([A-Za-z0-9+/_=-]{32,})/g, (_all, drive: string | undefined, blob: string) => (drive !== undefined
      ? drive + blob.split('/').map(name => (random(name) ? '***' : name)).join('/')
      : random(blob) ? '***' : blob))
    // A name with a space in it runs to the next slash.
    .replace(/([A-Za-z]:[\\/]+Users[\\/]+)(?:[^\\/:*?"<>|\r\n]+(?=[\\/])|[^\\/\s:*?"<>|]+)/gi, '$1…')
    .replace(/((?:^|[\s"'(=:])\/(?:home|Users)\/)[^/\s"':]+/g, '$1…')
}
