/**
 * Tool names shared by the confined router extension and the RPC client.
 *
 * Keeping them in one place prevents the prompt, the extension registration
 * and the RPC record filter from drifting apart.
 */
export const ROUTER_READ_TOOLS = [
  "pifv_list_dir",
  "pifv_read_text",
  "pifv_read_archive_entry",
  "pifv_search_ledger",
  "pifv_probe_file",
] as const;

/** The single structured exit of a routing run. */
export const ROUTER_SUBMIT_TOOL = "pifv_submit_plan";

export const ROUTER_TOOL_NAMES = [...ROUTER_READ_TOOLS, ROUTER_SUBMIT_TOOL];
