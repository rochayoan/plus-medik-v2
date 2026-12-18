// Banderas del motor de lectura de recetas para el cotizador web (src/web-photo-runtime.ts). Son LAS MISMAS que usa WhatsApp: el webhook (api/kapso/webhook.ts) las tiene escritas ahí mismo porque
// varias pruebas de frontera vigilan ese archivo; tests/web-photo.test.ts compara las dos copias y falla si se desalinean, así la web nunca lee distinto que WhatsApp.
export const ENGINE_FLAGS = { semanticPrimary: true, semanticAuto: true, partialAuto: true, handwrittenAuto: "on" } as const;
