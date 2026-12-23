export function normalizedUrl(input: string): string {
  const trimmed = input.trim()
  if (!trimmed) throw new Error('Enter a link destination.')
  const candidate = /^[a-z][a-z\d+.-]*:/iu.test(trimmed) ? trimmed : `https://${trimmed}`
  const url = new URL(candidate)
  if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) {
    throw new Error('Links must use HTTP, HTTPS, or email.')
  }
  return url.toString()
}

function isPrivateHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) return true
  const parts = host.split('.').map(Number)
  if (parts.length !== 4 || parts.some(Number.isNaN)) return false
  const [first, second] = parts
  return first === 0 || first === 10 || first === 127 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) || first >= 224
}

export function validatePublicWebUrl(value: unknown): URL {
  if (typeof value !== 'string' || !value.trim()) throw new Error('web_fetch requires a URL.')
  const url = new URL(value.trim())
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only HTTP and HTTPS webpages can be read.')
  if (url.username || url.password) throw new Error('Webpage URLs cannot contain credentials.')
  if (isPrivateHostname(url.hostname)) throw new Error('Private and local network URLs cannot be read.')
  return url
}
