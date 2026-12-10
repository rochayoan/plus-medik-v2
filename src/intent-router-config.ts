export type IntentRouterMode = "off" | "shadow" | "on";

export function resolveIntentRouterMode(env: Record<string, string | undefined>): IntentRouterMode {
  const raw = env.PLUSMEDIK_INTENT_ROUTER?.trim().toLowerCase();
  if (raw === "on") return "on";
  if (raw === "shadow") return "shadow";
  return "off";
}
