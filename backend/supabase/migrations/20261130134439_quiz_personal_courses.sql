create table public.quiz_personal_courses (
  account_id uuid not null references public.quiz_members(account_id) on delete cascade,
  course_id text not null check (course_id ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(course_id) <= 50),
  title text not null check (char_length(title) between 1 and 80),
  bank_version text not null check (char_length(bank_version) between 1 and 100),
  content jsonb not null check (octet_length(content::text) <= 1500000 and
    (jsonb_typeof(content->'questions') = 'array' and jsonb_typeof(content->'topics') = 'object') is true),
  primary key (account_id, course_id)
);

alter table public.quiz_personal_courses enable row level security;
revoke all on table public.quiz_personal_courses from public, anon, authenticated;
grant select on table public.quiz_personal_courses to authenticated;
grant select, insert, update, delete on table public.quiz_personal_courses to service_role;
create policy "read own personal course" on public.quiz_personal_courses
  for select to authenticated using ((select auth.uid()) = account_id);

-- A separate sync table keeps new course records invisible to older clients and
-- excludes private attempts from the shared course's rankings and desk reports.
create schema quiz_personal_private;
revoke all on schema quiz_personal_private from public, anon, authenticated;
grant usage on schema quiz_personal_private to authenticated;

create sequence quiz_personal_private.cursor_seq maxvalue 9007199254740991;
create table quiz_personal_private.records (
  account_id uuid not null,
  course_id text not null,
  kind text not null,
  record_key text not null check (char_length(record_key) between 1 and 160),
  revision bigint not null check (revision between 0 and 9999999999999),
  change_id uuid not null,
  payload jsonb not null check (octet_length(payload::text) <= 240000 and
    case
      when kind = 'star' then jsonb_typeof(payload) = 'boolean'
      when kind = 'note' then jsonb_typeof(payload) = 'string' and char_length(payload #>> '{}') <= 8000
      when kind = 'draft' then jsonb_typeof(payload) in ('object', 'null')
      when kind in ('history', 'session', 'test', 'attempt') then jsonb_typeof(payload) = 'object'
      else false
    end),
  sync_cursor bigint not null default nextval('quiz_personal_private.cursor_seq'),
  primary key (account_id, course_id, kind, record_key),
  foreign key (account_id, course_id) references public.quiz_personal_courses(account_id, course_id) on delete cascade
);
create index personal_course_records_cursor on quiz_personal_private.records (account_id, course_id, sync_cursor);
alter table quiz_personal_private.records enable row level security;
revoke all on table quiz_personal_private.records from public, anon, authenticated;
revoke all on sequence quiz_personal_private.cursor_seq from public, anon, authenticated;

create function quiz_personal_private.sync_course(
  expected_account uuid, expected_course text, changes jsonb, attempts jsonb, cursor bigint, page_size integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := (select auth.uid());
  bank public.quiz_personal_courses;
  event record;
  question jsonb;
  previous jsonb;
  input_event jsonb;
  picks text[];
  answer text[];
  watermark bigint;
  response jsonb;
begin
  if actor is null or actor is distinct from expected_account then
    raise exception 'personal_course_access_denied' using errcode = '42501';
  end if;
  select * into bank from public.quiz_personal_courses where account_id = actor and course_id = expected_course;
  if not found then
    raise exception 'personal_course_access_denied' using errcode = '42501';
  end if;
  if cursor is null or cursor not between 0 and 9007199254740991 or
    page_size is null or page_size not between 1 and 500 or
    jsonb_typeof(changes) is distinct from 'array' or jsonb_array_length(changes) > 100 or
    octet_length(changes::text) > 350000 or jsonb_typeof(attempts) is distinct from 'array' or
    jsonb_array_length(attempts) > 100 or octet_length(attempts::text) > 100000 or
    exists (select 1 from jsonb_array_elements(changes) item where item->>'kind' not in
      ('history', 'star', 'note', 'session', 'draft', 'test')) then
    raise exception 'quiz_invalid_sync_batch' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('quiz-personal:' || actor::text || ':' || expected_course, 0));
  select coalesce(max(sync_cursor), 0) into watermark from quiz_personal_private.records
    where account_id = actor and course_id = expected_course;
  if cursor > watermark then raise exception 'quiz_cursor_ahead' using errcode = '22023'; end if;

  for event in select * from jsonb_to_recordset(attempts) as input(
    event_id uuid, question_id text, selected jsonb, occurred_at bigint, mode text, catalog_version text
  ) loop
    if event.event_id is null or event.question_id is null or event.occurred_at is null or
      event.occurred_at not between 1 and 9999999999999 or event.mode is null or
      event.mode not in ('practice', 'chapter-test', 'review') or event.catalog_version is null or
      jsonb_typeof(event.selected) is distinct from 'array' then
      raise exception 'quiz_invalid_attempt' using errcode = '22023';
    end if;
    select array_agg(p order by p) into picks from jsonb_array_elements_text(event.selected) p;
    input_event := jsonb_build_object('event_id',event.event_id,'question_id',event.question_id,
      'selected',to_jsonb(picks),'occurred_at',event.occurred_at,'mode',event.mode,'catalog_version',event.catalog_version);
    select payload into previous from quiz_personal_private.records where account_id = actor and
      course_id = expected_course and kind = 'attempt' and record_key = event.event_id::text;
    if found then
      if (previous - array['correct','canonical_question_id','received_at','source']) is distinct from input_event then
        raise exception 'quiz_attempt_conflict' using errcode = '22023';
      end if;
      continue;
    end if;
    select q into question from jsonb_array_elements(bank.content->'questions') q
      where q->>'id' = event.question_id and q->>'type' in ('单选', '多选', '判断') limit 1;
    if not found or event.catalog_version <> bank.bank_version then
      raise exception 'quiz_catalog_unavailable' using errcode = '22023';
    end if;
    if picks is null or not (question->'options' ?& picks) or
      cardinality(picks) <> (select count(distinct pick) from unnest(picks) pick) then
      raise exception 'quiz_invalid_attempt' using errcode = '22023';
    end if;
    select array_agg(a order by a) into answer from jsonb_array_elements_text(question->'answer') a;
    insert into quiz_personal_private.records (account_id, course_id, kind, record_key, revision, change_id, payload)
      values (actor, expected_course, 'attempt', event.event_id::text, event.occurred_at, event.event_id,
        input_event || jsonb_build_object('correct',picks = answer,'canonical_question_id',event.question_id,
          'received_at',statement_timestamp(),'source','v2'));
  end loop;

  insert into quiz_personal_private.records as old (account_id, course_id, kind, record_key, revision, change_id, payload)
    select actor, expected_course, entry.kind, entry.record_key, entry.revision, entry.change_id, input.value->'payload'
    from jsonb_array_elements(changes) input(value)
    cross join lateral jsonb_to_record(input.value) as entry(kind text, record_key text, revision bigint, change_id uuid)
    on conflict (account_id, course_id, kind, record_key) do update set
      revision = excluded.revision, change_id = excluded.change_id, payload = excluded.payload, sync_cursor = excluded.sync_cursor
    where (excluded.revision, excluded.change_id) > (old.revision, old.change_id);

  with page as (
    select *, row_number() over (order by sync_cursor) as position
    from (select kind, record_key, revision, change_id, payload, sync_cursor from quiz_personal_private.records
      where account_id = actor and course_id = expected_course and sync_cursor > cursor
      order by sync_cursor limit page_size + 1) scoped
  )
  select jsonb_build_object('version',2,'has_more',count(*) > page_size,
    'next_cursor',coalesce(max(sync_cursor) filter (where position <= page_size),cursor),
    'ack',jsonb_build_object(
      'changes',coalesce((select jsonb_agg(value->'change_id') from jsonb_array_elements(changes)),'[]'::jsonb),
      'attempts',coalesce((select jsonb_agg(value->'event_id') from jsonb_array_elements(attempts)),'[]'::jsonb)),
    'rows',coalesce(jsonb_agg(jsonb_build_object('kind',kind,'record_key',record_key,'revision',revision,
      'change_id',change_id,'payload',payload,'sync_cursor',sync_cursor) order by sync_cursor)
      filter (where kind <> 'attempt' and position <= page_size),'[]'::jsonb),
    'attemptRows',coalesce(jsonb_agg(payload || jsonb_build_object('sync_cursor',sync_cursor) order by sync_cursor)
      filter (where kind = 'attempt' and position <= page_size),'[]'::jsonb))
  into response from page;
  return response;
end;
$$;

create function public.quiz_personal_course_sync(expected_account uuid, expected_course text,
  changes jsonb, attempts jsonb, cursor bigint, page_size integer)
  returns jsonb language sql security invoker set search_path = '' as $$
    select quiz_personal_private.sync_course(expected_account, expected_course, changes, attempts, cursor, page_size)
$$;
revoke all on function quiz_personal_private.sync_course(uuid,text,jsonb,jsonb,bigint,integer) from public, anon, authenticated;
grant execute on function quiz_personal_private.sync_course(uuid,text,jsonb,jsonb,bigint,integer) to authenticated;
revoke all on function public.quiz_personal_course_sync(uuid,text,jsonb,jsonb,bigint,integer) from public, anon, authenticated;
grant execute on function public.quiz_personal_course_sync(uuid,text,jsonb,jsonb,bigint,integer) to authenticated;
