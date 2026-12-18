-- Foto en curso cuando escribe una persona (dueño, 06-dic).
--
-- Regla: si una persona escribe desde WhatsApp Business, el agente se calla con ese paciente (pausa humana, como siempre). EXCEPCIÓN: la FOTO que el agente ya estaba
-- cotizando cuando la persona escribió termina y se envía (el dueño necesita ver cómo se cotiza cada imagen para corregir errores). Después de esa cotización, nada más:
-- los mensajes siguientes del paciente ya no se procesan (el claim ve la pausa) y cualquier otro procesamiento pendiente se bloquea como antes.
--
-- «Ya la estaba cotizando» = corrida de una IMAGEN de ese contacto, todavía en análisis (PROCESSING / ANALYZED), sin envío reservado, cuyo mensaje del paciente llegó ANTES
-- (o al mismo tiempo) que el mensaje de la persona. Esa corrida queda marcada con pause_exempt_at y la reserva y la comprobación final la dejan salir aunque el contacto
-- esté en pausa. Una pausa MANUAL del CRM (plusmedik_crm_attention_action) no respeta la excepción: bloquea también esa foto (send_blocked_at), como hoy.
--
-- Cambia: columna nueva plusmedik_audit_runs.pause_exempt_at; plusmedik_attention_register_human_message, plusmedik_audit_reserve_send y plusmedik_audit_confirm_send
-- (mismas firmas, mismo comportamiento para todo lo demás).

alter table public.plusmedik_audit_runs add column if not exists pause_exempt_at timestamptz;

-- ¿Es la foto de un paciente? Con turnos (plusmedik_turns) manda su tipo; sin turno (ruta clásica de fotos) basta el adjunto.
create or replace function public.plusmedik_audit_run_is_photo(p_run public.plusmedik_audit_runs)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_run.kapso_media_id is not null
     and coalesce((select t.turn_kind from public.plusmedik_turns t where t.run_id = p_run.id), 'IMAGE') = 'IMAGE';
$$;

-- ¿La excepción de la foto sigue valiendo? Sí, salvo que después de marcarla alguien haya pausado desde el CRM (la pausa manual siempre gana, también sobre una reserva ya hecha).
create or replace function public.plusmedik_audit_photo_exempt(p_run public.plusmedik_audit_runs)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_run.pause_exempt_at is not null
     and not exists (select 1 from public.plusmedik_attention_events e
                     where e.contact_key = p_run.contact_key and e.kind = 'CRM_MANUAL_PAUSE' and e.received_at >= p_run.pause_exempt_at);
$$;

create or replace function public.plusmedik_audit_reserve_send(p_run_id uuid, p_owner text, p_fence bigint, p_kind text, p_lease_seconds integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.plusmedik_audit_runs%rowtype;
  v_paused boolean := false;
begin
  if p_kind is null or p_kind not in ('quoted', 'no_quote', 'technical_issue', 'conversation') or p_lease_seconds is null or p_lease_seconds not between 1 and 900 then
    raise exception 'plusmedik_audit: invalid send reservation' using errcode = 'PT422';
  end if;
  v_run := public.plusmedik_audit_lock_leased(p_run_id, p_owner, p_fence);
  if v_run.send_state = 'RESERVED' then
    if v_run.send_kind = p_kind then
      return jsonb_build_object('status', 'reserved');
    end if;
    raise exception 'plusmedik_audit: send reserved with a different kind' using errcode = 'PT409';
  end if;
  if v_run.send_state <> 'NOT_RESERVED' then
    return jsonb_build_object('status', 'closed');
  end if;
  perform public.plusmedik_audit_prove(p_run_id, p_fence);
  -- La foto que ya se estaba cotizando cuando escribió la persona (pause_exempt_at) no la detiene la pausa humana; un bloqueo (send_blocked_at) sí.
  if v_run.contact_key is not null and not public.plusmedik_audit_photo_exempt(v_run) then
    select coalesce((select state = 'HUMAN_PAUSED' from public.plusmedik_attention_contacts where contact_key = v_run.contact_key), false) into v_paused;
  end if;
  if v_run.send_blocked_at is not null or v_paused then
    update public.plusmedik_audit_runs set
      send_state = 'CANCELLED',
      send_blocked_at = coalesce(send_blocked_at, now()),
      send_block_reason = coalesce(send_block_reason, 'HUMAN_PAUSED'),
      processing_status = case when processing_status in ('PROCESSING', 'ANALYZED', 'IGNORED') then 'COMPLETED' else processing_status end,
      completed_at = now(),
      lease_expires_at = now()
    where id = p_run_id;
    perform set_config('plusmedik.fence_proof', '', true);
    return jsonb_build_object('status', 'blocked');
  end if;
  update public.plusmedik_audit_runs set
    send_state = 'RESERVED',
    send_kind = p_kind,
    send_reserved_at = now(),
    lease_expires_at = now() + make_interval(secs => p_lease_seconds)
  where id = p_run_id;
  perform set_config('plusmedik.fence_proof', '', true);
  return jsonb_build_object('status', 'reserved');
end $$;

create or replace function public.plusmedik_audit_confirm_send(p_run_id uuid, p_owner text, p_fence bigint)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.plusmedik_audit_runs%rowtype;
  v_paused boolean := false;
begin
  v_run := public.plusmedik_audit_lock_leased(p_run_id, p_owner, p_fence);
  if v_run.send_state = 'CANCELLED' then
    return jsonb_build_object('status', 'blocked');
  end if;
  if v_run.send_state <> 'RESERVED' then
    return jsonb_build_object('status', 'closed');
  end if;
  -- Igual que en la reserva: la foto en curso (pause_exempt_at) sale aunque el contacto esté en pausa humana; un bloqueo explícito no.
  if v_run.contact_key is not null and not public.plusmedik_audit_photo_exempt(v_run) then
    select coalesce((select state = 'HUMAN_PAUSED' from public.plusmedik_attention_contacts where contact_key = v_run.contact_key), false) into v_paused;
  end if;
  if v_run.send_blocked_at is null and not v_paused then
    return jsonb_build_object('status', 'proceed');
  end if;
  perform public.plusmedik_audit_prove(p_run_id, p_fence);
  update public.plusmedik_audit_runs set
    send_state = 'CANCELLED',
    send_blocked_at = coalesce(send_blocked_at, now()),
    send_block_reason = coalesce(send_block_reason, 'HUMAN_PAUSED'),
    attention_reason = case when attention_reason = 'HUMAN_PAUSE_AFTER_RESERVATION' then null else attention_reason end,
    processing_status = case when processing_status in ('PROCESSING', 'ANALYZED', 'IGNORED') then 'COMPLETED' else processing_status end,
    completed_at = coalesce(completed_at, now()),
    lease_expires_at = now()
  where id = p_run_id;
  perform set_config('plusmedik.fence_proof', '', true);
  return jsonb_build_object('status', 'blocked');
end $$;

-- Igual que antes, salvo el bucle de pendientes: la foto en curso (anterior al mensaje de la persona) queda marcada como excepción en vez de bloquearse.
-- Resultado: lo de siempre + photo_in_progress_runs (cuántas fotos en curso se dejaron terminar).
create or replace function public.plusmedik_attention_register_human_message(p_event_key text, p_contact_key text, p_occurred_at timestamptz default null, p_reason text default 'HUMAN_WHATSAPP_BUSINESS_APP', p_source text default 'kapso_business_app')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_contact public.plusmedik_attention_contacts%rowtype;
  v_run public.plusmedik_audit_runs%rowtype;
  v_at timestamptz := coalesce(p_occurred_at, now());
  v_outcome text;
  v_blocked integer := 0;
  v_exempt integer := 0;
  v_late integer := 0;
  v_replied integer := 0;
begin
  if p_event_key is null or p_event_key !~ '^[A-Za-z0-9_.=:-]{1,200}$' or p_contact_key is null or p_contact_key !~ '^[0-9a-f]{64}$'
     or p_reason is null or p_reason !~ '^[A-Za-z0-9_.:-]{1,64}$' or p_source is null or p_source !~ '^[A-Za-z0-9_.:-]{1,64}$'
     or v_at < now() - interval '400 days' or v_at > now() + interval '1 day' then
    raise exception 'plusmedik_attention: invalid event' using errcode = 'PT422';
  end if;

  insert into public.plusmedik_attention_contacts (contact_key) values (p_contact_key) on conflict (contact_key) do nothing;
  select * into v_contact from public.plusmedik_attention_contacts where contact_key = p_contact_key for update;

  -- Duplicado (misma entrega reenviada o carrera entre webhooks): se serializa por el bloqueo del contacto.
  if exists (select 1 from public.plusmedik_attention_events where event_key = p_event_key) then
    return jsonb_build_object('outcome', 'duplicate', 'state', v_contact.state, 'revision', v_contact.revision);
  end if;

  if v_contact.state = 'HUMAN_PAUSED' then
    v_outcome := 'ALREADY_PAUSED';
    update public.plusmedik_attention_contacts set last_human_event_at = greatest(coalesce(last_human_event_at, v_at), v_at) where contact_key = p_contact_key;
  elsif v_contact.resumed_at is not null and v_at <= v_contact.resumed_at then
    -- Evento anterior a una reactivación legítima: no vuelve a pausar.
    v_outcome := 'STALE_IGNORED';
  else
    v_outcome := 'PAUSED';
    update public.plusmedik_attention_contacts set
      state = 'HUMAN_PAUSED', revision = revision + 1, paused_at = now(), pause_reason = p_reason, pause_source = p_source,
      last_human_event_at = greatest(coalesce(last_human_event_at, v_at), v_at)
    where contact_key = p_contact_key;
  end if;

  if v_outcome <> 'STALE_IGNORED' then
    -- Procesamientos pendientes del contacto (sin envío reservado): se bloquean, salvo la FOTO que ya se estaba cotizando antes del mensaje de la persona (termina y se envía).
    for v_run in
      select * from public.plusmedik_audit_runs
      where contact_key = p_contact_key and lease_fence is not null and send_state = 'NOT_RESERVED'
        and processing_status in ('PROCESSING', 'ANALYZED', 'IGNORED', 'FAILED') and send_blocked_at is null and pause_exempt_at is null
      for update
    loop
      perform public.plusmedik_audit_prove(v_run.id, v_run.lease_fence);
      if v_run.processing_status in ('PROCESSING', 'ANALYZED') and v_run.received_at <= v_at and public.plusmedik_audit_run_is_photo(v_run) then
        update public.plusmedik_audit_runs set pause_exempt_at = now() where id = v_run.id;
        v_exempt := v_exempt + 1;
      else
        update public.plusmedik_audit_runs set send_blocked_at = now(), send_block_reason = 'HUMAN_PAUSED' where id = v_run.id;
        v_blocked := v_blocked + 1;
      end if;
    end loop;
    -- Carrera que NO se puede evitar: ya hay un envío reservado o ya se respondió después del mensaje humano. Se cuenta y se marca la corrida.
    -- La foto en curso que sale por la excepción no es una carrera: no se marca.
    for v_run in
      select * from public.plusmedik_audit_runs
      where contact_key = p_contact_key and lease_fence is not null and attention_reason is null and pause_exempt_at is null
        and ((send_state = 'RESERVED') or (send_state in ('ACCEPTED', 'UNKNOWN') and send_reserved_at >= v_at))
      for update
    loop
      perform public.plusmedik_audit_prove(v_run.id, v_run.lease_fence);
      update public.plusmedik_audit_runs set
        attention_reason = case when v_run.send_state = 'RESERVED' then 'HUMAN_PAUSE_AFTER_RESERVATION' else 'BOT_REPLIED_AFTER_HUMAN_EVENT' end,
        attention_at = now()
      where id = v_run.id;
    end loop;
    select count(*) into v_late from public.plusmedik_audit_runs where contact_key = p_contact_key and lease_fence is not null and send_state = 'RESERVED' and pause_exempt_at is null;
    select count(*) into v_replied from public.plusmedik_audit_runs
      where contact_key = p_contact_key and lease_fence is not null and send_state in ('RESERVED', 'ACCEPTED', 'UNKNOWN') and send_reserved_at >= v_at and pause_exempt_at is null;
    perform set_config('plusmedik.fence_proof', '', true);
  end if;

  select * into v_contact from public.plusmedik_attention_contacts where contact_key = p_contact_key;
  insert into public.plusmedik_attention_events (event_key, contact_key, kind, outcome, occurred_at, state_revision, blocked_runs, late_reserved_runs, replied_after_event_runs, detail)
  values (p_event_key, p_contact_key, 'HUMAN_BUSINESS_APP', v_outcome, v_at, v_contact.revision, v_blocked, v_late, v_replied,
    jsonb_build_object('reason', p_reason, 'source', p_source, 'photo_in_progress_runs', v_exempt));
  return jsonb_build_object('outcome', v_outcome, 'state', v_contact.state, 'revision', v_contact.revision, 'blocked_runs', v_blocked, 'late_reserved_runs', v_late,
    'replied_after_event_runs', v_replied, 'photo_in_progress_runs', v_exempt);
end $$;

revoke all on function public.plusmedik_audit_run_is_photo(public.plusmedik_audit_runs) from public, anon, authenticated;
revoke all on function public.plusmedik_audit_photo_exempt(public.plusmedik_audit_runs) from public, anon, authenticated;
revoke all on function public.plusmedik_audit_reserve_send(uuid, text, bigint, text, integer) from public, anon, authenticated;
revoke all on function public.plusmedik_audit_confirm_send(uuid, text, bigint) from public, anon, authenticated;
revoke all on function public.plusmedik_attention_register_human_message(text, text, timestamptz, text, text) from public, anon, authenticated;
grant execute on function public.plusmedik_audit_reserve_send(uuid, text, bigint, text, integer) to service_role;
grant execute on function public.plusmedik_audit_confirm_send(uuid, text, bigint) to service_role;
grant execute on function public.plusmedik_attention_register_human_message(text, text, timestamptz, text, text) to service_role;
