/** Remote listings stay out of discovery until the product turns that option back on. */
export const WAREHOUSE_REMOTE_JOB_SEARCH_ENABLED = false;

/**
 * A missing warehouse RPC may fall through to search_jobs.
 * A statement timeout must not: search_jobs drops role families and times out too.
 */
export function continueWarehouseSearchAfterTaxonomyRpc(
  failure: "missing_rpc" | "statement_timeout"
): boolean {
  return failure === "missing_rpc";
}
