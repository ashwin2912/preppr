import { log } from "../core/lib/log";
import type { AppConfig } from "./index";
import { llmFromEnv } from "./kitchen/llm";
import { GoogleSheetSink } from "./kitchen/sheets/client";

/** What enabled modules need besides settings: the kitchen's order parser and Google Sheet export. */
export function moduleServices(cfg: AppConfig, env: NodeJS.ProcessEnv) {
  const kitchen = cfg.modules.some((m) => m.name === "kitchen");
  const picked = kitchen ? llmFromEnv(env) : null;
  if (kitchen && !picked) throw new Error("No parser API key: set ANTHROPIC_API_KEY, or LLM_PROVIDER + LLM_API_KEY + LLM_MODEL");
  const sheets = kitchen && cfg.googleServiceAccountJson && cfg.sheetId ? new GoogleSheetSink(cfg.googleServiceAccountJson, cfg.sheetId) : undefined;
  if (kitchen && !sheets) log.warn("Google Sheet sync off: set GOOGLE_SERVICE_ACCOUNT_JSON and SHEET_ID to turn it on");
  // Only kitchen code reads llm, and only when the kitchen is on.
  return { llm: picked?.llm ?? (null as never), sheets, parser: picked?.label ?? "none" };
}
