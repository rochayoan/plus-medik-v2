import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { findPostgresBin, startEphemeralPostgres, SUPABASE_BOOTSTRAP_SQL, type EphemeralPostgres, type PgDatabase } from "./support/ephemeral-postgres.js";

// Foto en curso cuando escribe una persona (dueño, 06-dic; migración 20261206000000_plusmedik_photo_in_progress.sql), contra un PostgreSQL REAL con TODAS las migraciones:
//   · la persona escribe → el contacto queda en pausa (como siempre);
//   · la FOTO que el agente ya estaba cotizando (su mensaje llegó antes que el de la persona) termina y se envía;
//   · después, nada más: el siguiente mensaje del paciente ya no se procesa; lo que no es esa foto se bloquea como antes; la pausa manual del CRM bloquea también la foto.

const bin = findPostgresBin();
if (!bin) console.warn("[foto-en-curso-db] PostgreSQL no disponible: se omiten las pruebas contra la base real.");
vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

const dir = join(__dirname, "..", "supabase", "migrations");
const MIGRATIONS = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
type Json = Record<string, any>;

describe.skipIf(!bin)("foto en curso cuando escribe una persona (PostgreSQL real)", () => {
  let server: EphemeralPostgres;
  let db: PgDatabase;
  let counter = 0;

  beforeAll(async () => {
    server = await startEphemeralPostgres(bin!);
    db = await server.createDatabase("foto_en_curso");
    await db.ok(SUPABASE_BOOTSTRAP_SQL);
    for (const file of MIGRATIONS) await db.applyFile(join(dir, file));
  });
  afterAll(async () => {
    await server?.stop();
  });

  const asService = (sql: string) => `set role service_role; ${sql}`;
  const first = (out: string): Json => JSON.parse(out.split("\n")[0]!);
  const call = async (sql: string): Promise<Json> => first(await db.ok(asService(sql)));
  const contact = () => createHash("sha256").update(`contacto-foto-${++counter}-${Date.now()}`).digest("hex");
  const messageId = () => `wamid.fc-${++counter}-${Date.now()}`;
  const OWNER = "owner-00000001";
  // Foto: con adjunto. Texto: sin adjunto.
  const claim = (message: string, key: string, media: string | null = "media-1") =>
    call(`select public.plusmedik_audit_claim_run('${message}', ${media === null ? "null" : `'${media}'`}, '${OWNER}', 120, 2, 'abc1234', '{}'::jsonb, 3, '${key}');`);
  const idOf = (message: string) => db.ok(`select id from public.plusmedik_audit_runs where kapso_message_id = '${message}'`);
  const row = async (message: string): Promise<Json> => JSON.parse(await db.ok(`select to_json(r) from public.plusmedik_audit_runs r where kapso_message_id = '${message}'`));
  const human = (key: string, at = "now()") => call(`select public.plusmedik_attention_register_human_message('human_business_app:${messageId()}', '${key}', ${at});`);
  const reserve = async (message: string) => call(`select public.plusmedik_audit_reserve_send('${await idOf(message)}'::uuid, '${OWNER}', 1, 'quoted', 120);`);
  const confirm = async (message: string) => call(`select public.plusmedik_audit_confirm_send('${await idOf(message)}'::uuid, '${OWNER}', 1);`);
  const crmPause = (key: string) => call(`select public.plusmedik_attention_crm_action('operacion-${++counter}-${Date.now()}', 'pause', '${key}', 'CRM_MANUAL_PAUSE', 'crm:system');`);

  it("la persona escribe mientras se cotiza una FOTO: el contacto queda en pausa, pero esa foto termina y se envía", async () => {
    const key = contact();
    const photo = messageId();
    await claim(photo, key);
    const result = await human(key);
    expect(result).toMatchObject({ outcome: "PAUSED", state: "HUMAN_PAUSED", blocked_runs: 0, photo_in_progress_runs: 1 });
    expect((await row(photo)).pause_exempt_at).toBeTruthy();
    expect((await row(photo)).send_blocked_at).toBeNull();
    expect(await reserve(photo)).toEqual({ status: "reserved" });
    expect(await confirm(photo)).toEqual({ status: "proceed" });
    // No es una carrera: la foto salió por la regla, no se marca.
    expect((await row(photo)).attention_reason).toBeNull();
  });

  it("después de esa foto, el agente se calla: el siguiente mensaje del paciente ya no se procesa", async () => {
    const key = contact();
    const photo = messageId();
    await claim(photo, key);
    await human(key);
    const next = messageId();
    const claimed = await claim(next, key, null);
    expect(claimed).toEqual({ outcome: "paused" });
    const nextPhoto = messageId();
    expect(await claim(nextPhoto, key)).toEqual({ outcome: "paused" });
  });

  it("un TEXTO en curso no tiene la excepción: se bloquea como antes", async () => {
    const key = contact();
    const text = messageId();
    await claim(text, key, null);
    expect(await human(key)).toMatchObject({ outcome: "PAUSED", blocked_runs: 1, photo_in_progress_runs: 0 });
    expect(await reserve(text)).toEqual({ status: "blocked" });
  });

  it("foto y texto en curso a la vez: la foto termina, el texto se bloquea", async () => {
    const key = contact();
    const [photo, text] = [messageId(), messageId()];
    await claim(photo, key);
    await claim(text, key, null);
    expect(await human(key)).toMatchObject({ blocked_runs: 1, photo_in_progress_runs: 1 });
    expect(await reserve(photo)).toEqual({ status: "reserved" });
    expect(await reserve(text)).toEqual({ status: "blocked" });
  });

  it("la persona escribió ANTES de que llegara la foto (su eco llegó tarde): la foto se bloquea", async () => {
    const key = contact();
    const photo = messageId();
    await claim(photo, key);
    expect(await human(key, "now() - interval '30 seconds'")).toMatchObject({ blocked_runs: 1, photo_in_progress_runs: 0 });
    expect(await reserve(photo)).toEqual({ status: "blocked" });
  });

  it("otro mensaje de la persona mientras la foto sigue en curso: la foto sigue con su excepción", async () => {
    const key = contact();
    const photo = messageId();
    await claim(photo, key);
    await human(key);
    expect(await human(key)).toMatchObject({ outcome: "ALREADY_PAUSED", blocked_runs: 0 });
    expect(await reserve(photo)).toEqual({ status: "reserved" });
    expect(await confirm(photo)).toEqual({ status: "proceed" });
  });

  it("la pausa MANUAL del CRM no respeta la excepción: bloquea también la foto en curso", async () => {
    const key = contact();
    const photo = messageId();
    await claim(photo, key);
    await human(key);
    await crmPause(key);
    expect(await reserve(photo)).toEqual({ status: "blocked" });
  });

  it("la pausa del CRM llega después de reservar: la comprobación final no deja salir la foto", async () => {
    const key = contact();
    const photo = messageId();
    await claim(photo, key);
    await human(key);
    expect(await reserve(photo)).toEqual({ status: "reserved" });
    await crmPause(key);
    expect(await confirm(photo)).toEqual({ status: "blocked" });
  });

  it("sin nadie escribiendo, todo sigue igual: la foto se reserva y se confirma", async () => {
    const key = contact();
    const photo = messageId();
    await claim(photo, key);
    expect(await reserve(photo)).toEqual({ status: "reserved" });
    expect(await confirm(photo)).toEqual({ status: "proceed" });
    expect((await row(photo)).pause_exempt_at).toBeNull();
  });
});
