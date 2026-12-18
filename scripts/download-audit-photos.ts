// Descarga las fotos de recetas desde Kapso a partir del CSV de la consulta Q13 (supabase/queries/plusmedik_fotos_analisis.sql).
// La base no guarda las imágenes: solo su identificador (kapso_media_id). Solo lee de Kapso; no envía mensajes ni llama a modelos.
//
//   npx tsx --env-file=.env scripts/download-audit-photos.ts --csv "ruta/Q13.csv" --phone-number-id <línea del laboratorio> [--out private-data/fotos] [--only af1779d9,f7b50205] [--limit 5]
//
//   Variables: KAPSO_API_KEY (y KAPSO_PHONE_NUMBER_ID si no se pasa --phone-number-id).
//
//   Las fotos son datos de salud de pacientes: quedan en private-data/ (fuera de git), no se suben a ningún lado y se borran al terminar la revisión.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { WhatsAppClient } from "@kapso/whatsapp-cloud-api";

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};
const flag = (name: string): string | undefined => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
};

// Q13 no tiene comas ni saltos de línea dentro de sus valores: basta separar por comas y quitar comillas.
function readRows(path: string): Array<Record<string, string>> {
  const lines = readFileSync(path, "utf8").replace(/^﻿/, "").split(/\r?\n/).filter((line) => line.trim() !== "");
  const cells = (line: string) => line.split(",").map((cell) => cell.replace(/^"|"$/g, ""));
  const head = cells(lines[0] ?? "");
  for (const column of ["fecha", "ejecucion", "media_id"]) if (!head.includes(column)) fail(`El CSV no tiene la columna «${column}»: usa el resultado de la consulta Q13.`);
  return lines.slice(1).map((line) => Object.fromEntries(cells(line).map((value, index) => [head[index] ?? "", value])));
}

function extensionOf(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "png";
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) return "webp";
  if (bytes[0] === 0x25 && bytes[1] === 0x50) return "pdf";
  return "bin";
}

const safe = (value: string | undefined): string => (value ?? "").replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 40);

async function main(): Promise<void> {
  const csv = flag("csv") ?? fail("Falta --csv con el resultado de la consulta Q13.");
  const kapsoApiKey = process.env.KAPSO_API_KEY ?? fail("Falta KAPSO_API_KEY.");
  // La línea que recibió las fotos auditadas puede no ser la del .env local (que suele ser la de pruebas).
  const phoneNumberId = flag("phone-number-id") ?? process.env.KAPSO_PHONE_NUMBER_ID ?? fail("Falta --phone-number-id o KAPSO_PHONE_NUMBER_ID.");
  const out = resolve(flag("out") ?? "private-data/fotos");
  if (!relative(resolve("private-data"), out) || relative(resolve("private-data"), out).startsWith("..")) fail("--out debe ser una carpeta dentro de private-data/ (está fuera de git).");

  const only = flag("only")?.split(",").map((id) => id.trim());
  const limit = Number(flag("limit") ?? Infinity);
  const rows = readRows(csv).filter((row) => row.media_id && row.media_id !== "null" && (!only || only.includes(row.ejecucion ?? ""))).slice(0, limit);
  mkdirSync(out, { recursive: true });
  const present = readdirSync(out);
  const client = new WhatsAppClient({ baseUrl: "https://api.kapso.ai/meta/whatsapp", kapsoApiKey });

  // El id del medio deja de resolverse en WhatsApp; Kapso conserva su propio enlace en el historial de mensajes entrantes. Se recorre una vez desde la foto más antigua pedida.
  const links = new Map<string, string>();
  const oldest = rows.map((row) => row.fecha ?? "").sort()[0];
  if (oldest) {
    const since = new Date(Date.parse(`${oldest.replace(" ", "T")}-04:00`) - 3600_000).toISOString();
    const seen = new Set<string>();
    for (let after: string | undefined; ; ) {
      const page = (await client.messages.query({ phoneNumberId, direction: "inbound", since, limit: 100, fields: "kapso(media_url)", ...(after ? { after } : {}) })) as unknown as {
        data?: Array<{ image?: { id?: string }; document?: { id?: string }; kapso?: { mediaUrl?: string } }>;
        paging?: { cursors?: { after?: string | null } };
      };
      for (const message of page.data ?? []) {
        const id = message.image?.id ?? message.document?.id;
        if (id && message.kapso?.mediaUrl) links.set(id, message.kapso.mediaUrl);
      }
      after = page.paging?.cursors?.after ?? undefined;
      if (!after || seen.has(after) || (page.data ?? []).length === 0) break;
      seen.add(after);
    }
    const linked = rows.filter((row) => links.has(row.media_id!)).length;
    console.log(`Kapso conserva enlace de ${linked} de las ${rows.length} fotos pedidas.`);
    if (linked === 0) console.log("Ninguna aparece en esta línea: revisa --phone-number-id.");
  }

  // Igual que el webhook: primero sin credenciales; la clave de Kapso solo se envía a un dominio de Kapso.
  async function fetchMedia(mediaId: string): Promise<Response> {
    const url = links.get(mediaId);
    if (!url) return (await client.media.download({ mediaId, phoneNumberId, as: "response" })) as Response;
    const response = await client.rawFetch(url);
    const host = new URL(url).hostname.toLowerCase();
    if ((response.status === 401 || response.status === 403) && (host === "kapso.ai" || host.endsWith(".kapso.ai"))) return client.fetch(url);
    return response;
  }

  let saved = 0;
  let skipped = 0;
  const failed: string[] = [];
  for (const row of rows) {
    const name = [safe(row.fecha), safe(row.ejecucion), safe(row.resultado), safe(row.tipo === "null" ? "" : row.tipo)].filter(Boolean).join("_");
    if (present.some((file) => file.startsWith(`${name}.`))) {
      skipped++;
      continue;
    }
    try {
      const data = await fetchMedia(row.media_id!);
      if (!data.ok) throw new Error(`HTTP ${data.status}`);
      const bytes = new Uint8Array(await data.arrayBuffer());
      const file = join(out, `${name}.${extensionOf(bytes)}`);
      if (!existsSync(file)) writeFileSync(file, bytes);
      saved++;
    } catch (error) {
      // Sin el cuerpo de la respuesta: solo el motivo corto.
      failed.push(`${row.fecha} ${row.ejecucion}: ${(error instanceof Error ? error.message : "error").slice(0, 120)}`);
    }
    await new Promise((done) => setTimeout(done, 200));
  }
  console.log(`Pedidas ${rows.length} · guardadas ${saved} · ya estaban ${skipped} · fallidas ${failed.length}`);
  console.log(`Carpeta: ${out}`);
  for (const line of failed) console.log(`  ${line}`);
}

main().catch((error) => fail(error instanceof Error ? error.message : "error"));
