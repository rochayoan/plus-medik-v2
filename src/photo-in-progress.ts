
// FOTO EN CURSO + TEXTO (05-dic, caso real): menú → foto de la receta → «1» → «¿Y qué costo tendría?». La foto tardó ~60 s en leerse; el «1» llegó antes, se contestó solo con «¿Qué estudios necesitas
// cotizar?» y la paciente sintió que no la escuchaban. En los chats reales (30-nov a 04-dic) el 40 % de las fotos llega con texto antes de la primera respuesta y casi siempre es SOBRE esa foto: el precio,
// «¿realizan?», el ayuno, el tipo de muestra, o cuáles de la foto quiere.
// Regla: un texto que llega mientras una foto (u otro archivo) del mismo contacto se está leyendo ESPERA a que termine. Después:
//   · si la foto ya respondió (cotización u opciones) y el texto solo pedía eso («1», «cotización por favor», «¿cuánto sale?», «¿realizan?», «gracias»), no se repite nada;
//   · si pregunta otra cosa («¿tengo que ir en ayunas?», «solo la toxina»), el agente responde con la respuesta de la foto ya a la vista;
//   · si la foto se calló (no era una receta) o no se pudo enviar (una persona tomó el chat), el texto se atiende como siempre.
// Solo lee la base (GET); ante cualquier duda o error dice «no hay foto en curso» y nada cambia.

export interface MediaRunsReader {
  // Corridas de archivos (foto, audio, documento) del contacto recibidas desde `sinceIso`: cuántas siguen en proceso.
  mediaInProgress(contactKey: string, sinceIso: string): Promise<{ total: number; running: number }>;
  // ¿Se le envió al contacto alguna respuesta del asistente después de `sinceIso`?
  answeredSince(contactKey: string, sinceIso: string): Promise<boolean>;
}

export function createMediaRunsReader(options: { baseUrl?: string; serviceKey?: string; fetchFn?: typeof fetch; timeoutMs?: number } = {}): MediaRunsReader {
  const baseUrl = (options.baseUrl ?? process.env.SUPABASE_URL)?.replace(/\/+$/, "");
  const serviceKey = options.serviceKey ?? process.env.SUPABASE_SERVICE_ROLE_KEY;
  const fetchFn = options.fetchFn ?? fetch;
  const valid = (contactKey: string) => Boolean(baseUrl && serviceKey && /^[0-9a-f]{64}$/.test(contactKey));
  const rows = async (query: string): Promise<Array<Record<string, unknown>> | undefined> => {
    try {
      const response = await fetchFn(`${baseUrl}/rest/v1/plusmedik_audit_runs?${query}`, { headers: { apikey: serviceKey!, Authorization: `Bearer ${serviceKey}` }, signal: AbortSignal.timeout(options.timeoutMs ?? 2500) });
      if (!response.ok) return undefined;
      const body = (await response.json().catch(() => undefined)) as unknown;
      return Array.isArray(body) ? (body as Array<Record<string, unknown>>) : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    async mediaInProgress(contactKey, sinceIso) {
      if (!valid(contactKey)) return { total: 0, running: 0 };
      const found = await rows(`contact_key=eq.${contactKey}&kapso_media_id=not.is.null&received_at=gte.${encodeURIComponent(sinceIso)}&select=completed_at&limit=20`);
      if (!found) return { total: 0, running: 0 };
      return { total: found.length, running: found.filter((row) => row.completed_at === null || row.completed_at === undefined).length };
    },
    async answeredSince(contactKey, sinceIso) {
      if (!valid(contactKey)) return false;
      const found = await rows(`contact_key=eq.${contactKey}&send_state=eq.ACCEPTED&send_reserved_at=gt.${encodeURIComponent(sinceIso)}&select=id&limit=1`);
      return Boolean(found && found.length > 0);
    }
  };
}

export interface PhotoInProgressWait {
  reader: MediaRunsReader;
  // ¿El texto solo pide lo que la foto ya responde («1», «¿cuánto sale?», «¿realizan?», «gracias»)? Lo da el cableado de Vercel (photo-followup del núcleo conversacional). Sin él, nunca se calla: solo se espera.
  onlyAsksWhatThePhotoAnswers?(text: string): boolean;
  // Cuánto se espera como máximo a que termine la lectura (por defecto 150 s: una foto difícil tarda ~60 s y una foto dudosa espera además hasta 45 s al texto).
  maxWaitMs?: number;
  pollMs?: number;
  // Desde cuánto antes del texto se buscan fotos (por defecto 5 min).
  lookBackMs?: number;
  sleep?(ms: number): Promise<void>;
}

export type PhotoWaitOutcome =
  | { kind: "NO_PHOTO" }
  // Había foto(s) y ya terminaron. `answered`: después del texto salió alguna respuesta del asistente (la de la foto).
  | { kind: "PHOTO_DONE"; answered: boolean; waitedMs: number }
  | { kind: "TIMEOUT"; waitedMs: number };

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Espera a que terminen las fotos del contacto que llegaron poco antes (o junto) con el texto escrito en `writtenAtMs`.
export async function waitForPhotoInProgress(wait: PhotoInProgressWait, contactKey: string, writtenAtMs: number): Promise<PhotoWaitOutcome> {
  const since = new Date(writtenAtMs - (wait.lookBackMs ?? 5 * 60_000)).toISOString();
  const sleep = wait.sleep ?? realSleep;
  const pollMs = wait.pollMs ?? 3000;
  const maxWaitMs = wait.maxWaitMs ?? 150_000;
  let state = await wait.reader.mediaInProgress(contactKey, since).catch(() => ({ total: 0, running: 0 }));
  if (state.running === 0) return { kind: "NO_PHOTO" };
  let waited = 0;
  while (state.running > 0) {
    if (waited >= maxWaitMs) return { kind: "TIMEOUT", waitedMs: waited };
    const step = Math.min(pollMs, maxWaitMs - waited);
    await sleep(step);
    waited += step;
    state = await wait.reader.mediaInProgress(contactKey, since).catch(() => ({ total: 0, running: 0 }));
  }
  const answered = await wait.reader.answeredSince(contactKey, new Date(writtenAtMs).toISOString()).catch(() => false);
  return { kind: "PHOTO_DONE", answered, waitedMs: waited };
}

