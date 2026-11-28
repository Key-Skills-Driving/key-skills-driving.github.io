// Small pieces shared by the school server's modules.

// A refusal the app shows as-is. `code` lets the app react without reading the words
// (signed-out, needs-pin, locked ...).
export class Refusal extends Error {
  constructor(status, message, code = '') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// `required` names the field for messages ("notes", "first name"); leave it out for optional fields.
export function text(value, max, required) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (required && !s) throw new Refusal(400, `Nothing to go on: the ${required} came through empty.`);
  if (s.length > max) throw new Refusal(413, `That ${required || 'text'} is too long.`);
  return s;
}

export async function sha256(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function randomHex(bytes = 16) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function b64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(s) {
  const padded = s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=');
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}
