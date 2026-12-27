import { randomBytes } from 'node:crypto';

/** The scrypt hash better-auth checks passwords against. */
export { hashPassword } from 'better-auth/crypto';

/** A password for `aivoy users reset-password`: 120 random bits. */
export function generatePassword(): string {
  return randomBytes(15).toString('base64url');
}
