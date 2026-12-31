export const STAFF_PASSWORD_MIN_LENGTH = 12;
export const STAFF_PASSWORD_MAX_LENGTH = 128;

/**
 * Operator-set staff passwords are stored exactly as typed: surrounding
 * whitespace is part of the password, so it is never trimmed. Returns an
 * error message naming `source`, or null when the password is acceptable.
 */
export function staffPasswordPolicyError(
  password: string | undefined,
  source: string,
): string | null {
  if (!password || !password.trim()) {
    return `${source} is required.`;
  }
  if (
    password.length < STAFF_PASSWORD_MIN_LENGTH ||
    password.length > STAFF_PASSWORD_MAX_LENGTH
  ) {
    return `${source} must be between ${STAFF_PASSWORD_MIN_LENGTH} and ${STAFF_PASSWORD_MAX_LENGTH} characters.`;
  }
  return null;
}
