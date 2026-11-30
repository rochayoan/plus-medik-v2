import { createWebPhotoRoute } from "../../src/web-photo-runtime.js";

// POST /api/web/photo: API servidor a servidor para el cotizador web de los médicos (ver src/web-photo.ts). Lee una foto de receta con el mismo motor de WhatsApp. APAGADA por defecto: responde 503.
export const POST = createWebPhotoRoute();
