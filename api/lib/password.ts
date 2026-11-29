import bcryptjs from "bcryptjs";

export function hashPassword(password: string): Promise<string> {
  return bcryptjs.hash(password, 12);
}

export function verifyPassword(
  password: string,
  hash: string
): Promise<boolean> {
  return bcryptjs.compare(password, hash);
}