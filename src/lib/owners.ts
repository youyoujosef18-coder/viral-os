/**
 * Owner accounts named by the workspace's creator, stored as SHA-256 of the lower-cased email so the
 * address itself isn't published with the source code. A matching account becomes owner when it signs
 * up or signs in, and the deploy-time migration step promotes it if it already exists.
 * Kept free of imports so build scripts can use it.
 */
export const BOOTSTRAP_OWNER_SHA256: string[] = ["fe97fb133463dfcae7b23517a19c81f2179bc09ad72b41dfd69a5fbe1015761d"];
