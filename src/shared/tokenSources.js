/** Source ids used by the token ledger and the Token totals UI. */
export const OPENCODE_USAGE_SOURCE_ID = "opencode-usage";

/** True for imported series that did not come from a probed local endpoint. */
export function isExternalTokenSource(sparkId) {
  return sparkId === OPENCODE_USAGE_SOURCE_ID || sparkId.startsWith("fox-services@");
}
