import { analyzeImage } from "./analyze.js";
import { ENGINE_FLAGS } from "./engine-flags.js";
import { resolveMedicalReasoning } from "./medical-reasoning-openai.js";
import { loadActiveCatalog } from "./supabase-catalog.js";
import { resolveWebQuoteConfig } from "./web-quote.js";
import { handleWebPhoto } from "./web-photo.js";

// Cableado de producción de POST /api/web/photo. Aparte de web-quote-runtime.ts para que el catálogo y la cotización no carguen el motor de lectura.
const log = (event: string, data: Record<string, unknown>) => console.log(JSON.stringify({ app: "plusmedik", event, ...data }));

export function createWebPhotoRoute() {
  // El mismo razonamiento médico que WhatsApp (PLUSMEDIK_MEDICAL_REASONING; apagado por defecto: sin variable no hay llamadas extra).
  const medicalReasoning = resolveMedicalReasoning(process.env, log);
  return (request: Request): Promise<Response> => handleWebPhoto(request, {
    ...(medicalReasoning ? { medicalReasoning } : {}),
    config: resolveWebQuoteConfig(process.env),
    loadCatalog: () => loadActiveCatalog(),
    // El mismo motor y las mismas banderas que WhatsApp.
    analyze: ({ imageBase64, mimeType, catalog }) => analyzeImage({ imageBase64, mimeType, catalog, ...ENGINE_FLAGS }),
    log
  });
}
