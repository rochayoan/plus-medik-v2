-- Análisis de fotos de recetas (noviembre 2026, hora de Bolivia). SOLO SELECT: no modifica nada.
-- Ejecutar una consulta a la vez en el editor SQL de Supabase. Para otro periodo, cambiar las dos fechas del bloque «fotos».
-- «Foto» = ejecución con análisis, o que llegó a llamar a un lector o a la señal de documento.
-- La auditoría NO guarda el texto leído de la receta ni el mensaje enviado: solo códigos, estudios del catálogo y precios.

-- Q1: Resultado del análisis y respuesta de la propia ejecución
with fotos as (
  select r.* from public.plusmedik_audit_runs r
  where r.received_at >= timestamptz '2026-11-01 00:00-04' and r.received_at < timestamptz '2026-12-01 00:00-04'
    and (r.analysis_outcome is not null or exists (select 1 from public.plusmedik_audit_model_calls m where m.run_id = r.id
         and (m.stage = 'openai-reader' or m.stage like 'gemini%' or m.stage like 'openai-document%')))
)
select coalesce(analysis_outcome, 'SIN_ANALISIS') as resultado, coalesce(reply_kind, '(sin respuesta propia)') as respuesta,
       count(*) as fotos, round(100.0 * count(*) / sum(count(*)) over (), 1) as pct
from fotos group by 1, 2 order by 1, 3 desc;

-- Q2: Recetas (se excluye NOT_A_REQUEST) y estudios cotizados
with fotos as (
  select r.* from public.plusmedik_audit_runs r
  where r.received_at >= timestamptz '2026-11-01 00:00-04' and r.received_at < timestamptz '2026-12-01 00:00-04'
    and r.analysis_outcome is not null and coalesce(r.document_summary->>'type', '') <> 'NOT_A_REQUEST'
), e as (select s.* from public.plusmedik_audit_studies s join fotos f on f.id = s.run_id)
select (select count(*) from fotos) as recetas,
       (select count(*) from fotos where analysis_outcome = 'AUTO_COMPLETE') as completas,
       (select count(*) from fotos where analysis_outcome = 'AUTO_PARTIAL') as parciales,
       (select count(*) from fotos where analysis_outcome = 'HUMAN_REVIEW') as nada_cotizado,
       (select count(*) from e) as estudios,
       (select count(*) from e where decision = 'AUTO') as estudios_cotizados,
       (select round(100.0 * count(*) filter (where decision = 'AUTO') / nullif(count(*), 0), 1) from e) as pct_cotizado;

-- Q3: Evolución por semana
with fotos as (
  select r.* from public.plusmedik_audit_runs r
  where r.received_at >= timestamptz '2026-11-01 00:00-04' and r.received_at < timestamptz '2026-12-01 00:00-04'
    and (r.analysis_outcome is not null or exists (select 1 from public.plusmedik_audit_model_calls m where m.run_id = r.id
         and (m.stage = 'openai-reader' or m.stage like 'gemini%' or m.stage like 'openai-document%')))
)
select date_trunc('week', received_at at time zone 'America/La_Paz')::date as semana_desde, count(*) as fotos,
       count(*) filter (where analysis_outcome = 'AUTO_COMPLETE') as completas,
       count(*) filter (where analysis_outcome = 'AUTO_PARTIAL') as parciales,
       count(*) filter (where analysis_outcome = 'HUMAN_REVIEW') as revision,
       count(*) filter (where analysis_outcome is null) as sin_analisis
from fotos group by 1 order by 1;

-- Q4: Llamadas de IA fallidas por día
select (r.received_at at time zone 'America/La_Paz')::date as dia, m.stage, m.outcome, m.error_kind, count(distinct r.id) as fotos
from public.plusmedik_audit_runs r join public.plusmedik_audit_model_calls m on m.run_id = r.id
where r.received_at >= timestamptz '2026-11-01 00:00-04' and r.received_at < timestamptz '2026-12-01 00:00-04'
  and m.outcome not in ('OK', 'CACHE_HIT') and (m.stage = 'openai-reader' or m.stage like 'gemini%' or m.stage like 'openai-%')
group by 1, 2, 3, 4 order by 1, 2;

-- Q5: Fotos que fallaron y no recibieron cotización del agente en las 24 h siguientes
select count(*) as fallidas,
       count(*) filter (where not exists (
         select 1 from public.plusmedik_audit_runs o
         where o.contact_key = f.contact_key and o.id <> f.id and o.reply_state = 'ACCEPTED' and o.reply_kind = 'quoted'
           and o.received_at between f.received_at - interval '60 seconds' and f.received_at + interval '24 hours')) as sin_cotizacion_24h
from public.plusmedik_audit_runs f
where f.received_at >= timestamptz '2026-11-01 00:00-04' and f.received_at < timestamptz '2026-12-01 00:00-04'
  and f.error_code = 'AI_PROCESSING_FAILED'
  and exists (select 1 from public.plusmedik_audit_model_calls m where m.run_id = f.id
      and (m.stage = 'openai-reader' or m.stage like 'gemini%' or m.stage like 'openai-document%'));

-- Q6: Motivos por los que un estudio quedó sin cotizar
select b.blocker as motivo, count(*) as estudios, count(distinct s.run_id) as fotos
from public.plusmedik_audit_runs r
join public.plusmedik_audit_studies s on s.run_id = r.id
cross join lateral jsonb_array_elements_text(s.blockers) as b(blocker)
where r.received_at >= timestamptz '2026-11-01 00:00-04' and r.received_at < timestamptz '2026-12-01 00:00-04' and s.decision <> 'AUTO'
group by 1 order by 2 desc, 1;

-- Q7: Dudas entre opciones que más se repiten (2 a 6 opciones)
with dudas as (
  select s.id, string_agg(t.name, '  /  ' order by t.name) as opciones
  from public.plusmedik_audit_runs r
  join public.plusmedik_audit_studies s on s.run_id = r.id
  cross join lateral jsonb_array_elements(s.candidate_codes) as c(item)
  join public.lab_tests t on t.id::text = c.item->>'id'
  where r.received_at >= timestamptz '2026-11-01 00:00-04' and r.received_at < timestamptz '2026-12-01 00:00-04'
    and s.decision <> 'AUTO' and jsonb_array_length(s.candidate_codes) between 2 and 6
  group by s.id
)
select opciones, count(*) as veces from dudas group by 1 having count(*) >= 2 order by 2 desc, 1;

-- Q8: Tipo de documento y paradas de toda la receta
select r.analysis_outcome as resultado, r.document_summary->>'type' as tipo, r.recipe_stops::text as paradas, count(*) as fotos
from public.plusmedik_audit_runs r
where r.received_at >= timestamptz '2026-11-01 00:00-04' and r.received_at < timestamptz '2026-12-01 00:00-04' and r.analysis_outcome is not null
group by 1, 2, 3 order by 4 desc, 1, 2;

-- Q9: Clasificadas «no es un pedido» pero con 3 o más estudios detectados (revisar la imagen)
select (r.received_at at time zone 'America/La_Paz')::timestamp(0) as fecha, left(r.id::text, 8) as ejecucion, count(s.id) as estudios, r.reply_kind
from public.plusmedik_audit_runs r join public.plusmedik_audit_studies s on s.run_id = r.id
where r.received_at >= timestamptz '2026-11-01 00:00-04' and r.received_at < timestamptz '2026-12-01 00:00-04' and r.document_summary->>'type' = 'NOT_A_REQUEST'
group by r.id, r.received_at, r.reply_kind having count(s.id) >= 3 order by 1;

-- Q10: Cotizaciones calculadas: ¿llegaron al paciente?
select f.analysis_outcome as resultado,
  case
    when f.reply_kind = 'quoted' and f.reply_state = 'ACCEPTED' then '1 enviada por la misma ejecución'
    when f.send_block_reason is not null then '5 bloqueada: ' || f.send_block_reason
    when exists (select 1 from public.plusmedik_audit_runs o where o.contact_key = f.contact_key and o.id <> f.id and o.reply_state = 'ACCEPTED' and o.reply_kind = 'quoted'
         and o.received_at between f.received_at - interval '60 seconds' and f.received_at + interval '10 minutes') then '2 hubo cotización de otra ejecución en 10 min'
    when (f.reply_state = 'ACCEPTED') or exists (select 1 from public.plusmedik_audit_runs o where o.contact_key = f.contact_key and o.id <> f.id and o.reply_state = 'ACCEPTED'
         and o.received_at between f.received_at - interval '60 seconds' and f.received_at + interval '10 minutes') then '3 solo respuesta no marcada como cotización'
    else '4 sin respuesta del agente en 10 min'
  end as entrega, count(*) as fotos
from public.plusmedik_audit_runs f
where f.received_at >= timestamptz '2026-11-01 00:00-04' and f.received_at < timestamptz '2026-12-01 00:00-04' and f.analysis_outcome in ('AUTO_COMPLETE', 'AUTO_PARTIAL')
group by 1, 2 order by 2, 1;

-- Q11: Tiempo de proceso por foto (segundos)
select count(*) as fotos,
       round(percentile_cont(0.5) within group (order by extract(epoch from completed_at - received_at))::numeric, 1) as mediana_s,
       round(percentile_cont(0.9) within group (order by extract(epoch from completed_at - received_at))::numeric, 1) as p90_s,
       round(max(extract(epoch from completed_at - received_at))::numeric, 1) as max_s
from public.plusmedik_audit_runs
where received_at >= timestamptz '2026-11-01 00:00-04' and received_at < timestamptz '2026-12-01 00:00-04' and analysis_outcome is not null and completed_at is not null;

-- Q12: Detalle foto por foto: qué se cotizó, cuánto y qué quedó pendiente
with fotos as (
  select r.* from public.plusmedik_audit_runs r
  where r.received_at >= timestamptz '2026-11-01 00:00-04' and r.received_at < timestamptz '2026-12-01 00:00-04'
    and (r.analysis_outcome is not null or exists (select 1 from public.plusmedik_audit_model_calls m where m.run_id = r.id
         and (m.stage = 'openai-reader' or m.stage like 'gemini%' or m.stage like 'openai-document%')))
), lineas as (
  select distinct s.run_id, l.item->>'labTestId' as id, (l.item->>'priceBs')::numeric as precio
  from public.plusmedik_audit_studies s join fotos f on f.id = s.run_id cross join lateral jsonb_array_elements(s.quoted_lines) as l(item)
), cotizado as (
  select l.run_id, string_agg(coalesce(t.name, l.id) || ' = Bs ' || l.precio, ' | ' order by t.name) as estudios, sum(l.precio) as total_bs
  from lineas l left join public.lab_tests t on t.id::text = l.id group by l.run_id
), pendiente as (
  select s.run_id, count(*) as n, string_agg(
    '[' || coalesce((select string_agg(x, '+') from jsonb_array_elements_text(s.blockers) as x), '') || '] ' ||
    coalesce((select string_agg(t.name, ' / ' order by t.name) from jsonb_array_elements(s.candidate_codes) as c(item) join public.lab_tests t on t.id::text = c.item->>'id'), 'sin opciones'),
    ' | ' order by s.study_index) as detalle
  from public.plusmedik_audit_studies s join fotos f on f.id = s.run_id where s.decision <> 'AUTO' group by s.run_id
)
select (f.received_at at time zone 'America/La_Paz')::timestamp(0) as fecha, left(f.id::text, 8) as ejecucion,
       coalesce(f.analysis_outcome, 'SIN_ANALISIS') as resultado, f.document_summary->>'type' as tipo, f.reply_kind as respuesta, f.error_code as error,
       c.estudios as cotizado, c.total_bs, coalesce(p.n, 0) as pendientes, p.detalle as detalle_pendiente
from fotos f left join cotizado c on c.run_id = f.id left join pendiente p on p.run_id = f.id
order by f.received_at;

-- Q13: Identificadores de las fotos, para descargarlas con scripts/download-audit-photos.ts (la base NO guarda las imágenes)
with fotos as (
  select r.* from public.plusmedik_audit_runs r
  where r.received_at >= timestamptz '2026-11-01 00:00-04' and r.received_at < timestamptz '2026-12-01 00:00-04'
    and (r.analysis_outcome is not null or exists (select 1 from public.plusmedik_audit_model_calls m where m.run_id = r.id
         and (m.stage = 'openai-reader' or m.stage like 'gemini%' or m.stage like 'openai-document%')))
)
select to_char(received_at at time zone 'America/La_Paz', 'YYYY-MM-DD HH24:MI:SS') as fecha, left(id::text, 8) as ejecucion,
       coalesce(analysis_outcome, 'SIN_ANALISIS') as resultado, document_summary->>'type' as tipo, kapso_media_id as media_id
from fotos where kapso_media_id is not null
order by received_at;
