import { allowedEmail, type AuthUser } from "./auth.js";

/** The person whose machine this is. Not the same as `role === "owner"`: with
 *  tenants, every full account has that role. Machine vitals, plan limits and
 *  Claude identities belong to the host alone. */
export function isHost(user: AuthUser | undefined): boolean {
  return !!user && user.role === "owner" && !user.viaLink && user.email.toLowerCase() === allowedEmail();
}
