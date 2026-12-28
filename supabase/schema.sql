create extension if not exists pgcrypto;

create table if not exists public.sessions (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  code text unique not null,
  status text not null default 'active' check (status in ('active', 'ended')),
  danmaku_enabled boolean not null default true,
  anonymous_enabled boolean not null default true,
  current_question_id uuid null,
  -- The 討論板 that is open, which is not the same thing as the question the
  -- class is on. A board is a place rather than a moment: the presenter opens
  -- one for a topic, carries on teaching and dispatching other questions, and
  -- the class can go back to the board and add to it the whole time. Kept
  -- beside current_question_id rather than in it, because the student page
  -- shows exactly one current question and a board would have to fight it.
  board_question_id uuid null,
  short_join_url text null,
  exit_ticket_prompt text null,
  exit_ticket_prompt_en text null,
  exit_ticket_category text null check (exit_ticket_category in ('lesson_summary', 'learning_assessment', 'course_satisfaction', 'student_question')),
  exit_ticket_response_type text null check (exit_ticket_response_type in ('text', 'rating')),
  recording_enabled boolean not null default false,
  captions_enabled boolean not null default false,
  caption_status text not null default 'idle' check (caption_status in ('idle', 'starting', 'live', 'error')),
  caption_source_language text not null default 'zh-tw',
  caption_display_language text not null default 'zh-tw',
  caption_font_size integer not null default 32 check (caption_font_size between 24 and 96),
  caption_font_bold boolean not null default false,
  caption_position text not null default 'bottom' check (caption_position in ('top', 'center', 'bottom')),
  caption_started_at timestamptz null,
  interpretation_enabled boolean not null default false,
  interpretation_audio_enabled boolean not null default false,
  interpretation_languages text[] not null default '{}'::text[],
  created_at timestamptz not null default now(),
  ended_at timestamptz null,
  constraint sessions_captions_require_recording check (not captions_enabled or recording_enabled)
);

create table if not exists public.participants (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  name text not null,
  device_id text not null,
  joined_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  unfocused_ms bigint not null default 0,
  focus_streak_ms bigint not null default 0,
  -- Set when the presenter removes someone from the class list. The row stays,
  -- because every answer, message and recording they made hangs off it by a
  -- cascading key — deleting it would take the lesson's evidence with it. The
  -- device_id is rewritten at the same time so the unique constraint below no
  -- longer blocks that device from joining again under a corrected name.
  removed_at timestamptz null,
  -- Set when the student asks to be called on, cleared when the presenter
  -- acknowledges it. A timestamp rather than a flag so the class list can put
  -- the longest-waiting hand first.
  hand_raised_at timestamptz null,
  unique (session_id, device_id)
);

create table if not exists public.presenter_session_keys (
  session_id uuid not null references public.sessions(id) on delete cascade,
  token_hash text not null,
  created_at timestamptz not null default now(),
  primary key (session_id, token_hash)
);

-- Existing presenter tokens remain valid while another device joins.
do $$
begin
  if exists (
    select 1 from pg_constraint
    where conrelid = 'public.presenter_session_keys'::regclass
      and conname = 'presenter_session_keys_pkey'
      and cardinality(conkey) = 1
  ) then
    alter table public.presenter_session_keys
      drop constraint presenter_session_keys_pkey,
      add primary key (session_id, token_hash);
  end if;
end;
$$;

create table if not exists public.participant_session_keys (
  participant_id uuid primary key references public.participants(id) on delete cascade,
  token_hash text not null,
  created_at timestamptz not null default now()
);

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  participant_name text not null,
  content text not null,
  anonymous_at_display boolean not null default true,
  displayed boolean not null default false,
  created_at timestamptz not null default now()
);

create table if not exists public.screenshots (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  storage_path text not null,
  public_url text not null,
  screen_summary jsonb null,
  ai_status text not null default 'skipped' check (ai_status in ('pending', 'success', 'failed', 'skipped')),
  created_at timestamptz not null default now()
);

create table if not exists public.questions (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  screenshot_id uuid null references public.screenshots(id) on delete set null,
  type text not null check (type in ('send_screen', 'poll', 'rating', 'multiple_choice', 'true_false', 'short_answer', 'pronunciation', 'oral_response', 'custom_quiz', 'file_upload', 'drawing', 'hotspot', 'ordering', 'matching', 'board', 'camera_poll')),
  status text not null default 'active' check (status in ('draft', 'active', 'stopped', 'closed')),
  title text not null default '',
  prompt_text text null,
  options jsonb not null default '[]'::jsonb,
  allow_multiple boolean not null default false,
  correct_answer text null,
  correct_answers text[] not null default '{}'::text[],
  started_at timestamptz null default now(),
  -- Null means untimed. Two clocks rather than one because the pause before
  -- speaking IS the exercise in a spoken challenge, while a written question
  -- has nothing to prepare; one combined field would lie about one of them.
  prepare_seconds integer null check (prepare_seconds is null or prepare_seconds between 5 and 300),
  answer_seconds integer null check (answer_seconds is null or answer_seconds between 5 and 600),
  -- How many points one student may drop on a hotspot image. Null everywhere else.
  max_pins integer null check (max_pins is null or max_pins between 1 and 10),
  -- The selectable side of a matching question. `options` holds the prompts,
  -- this holds what they are matched against, shuffled. Both are visible; only
  -- the pairing between them is secret, and that lives in question_keys.
  choices text[] not null default '{}'::text[],
  -- 排序題 only: the pieces are one sentence cut up, not a list of things to
  -- rank. Length cannot tell the two apart — four short opinions look exactly
  -- like four words — so the presenter says which it is when they dispatch.
  sentence_mode boolean not null default false,
  -- Whether the class sees the capture the question was made from. True for the
  -- types that are *about* the picture; 排序題 and 配對題 ask for it explicitly,
  -- because for a sliced ordering the uncut original is the answer key.
  share_screenshot boolean not null default true,
  camera_gesture_map text[] not null default '{}'::text[],
  camera_result jsonb null,
  camera_published_at timestamptz null,
  -- Bumped by 再做一次 so the class can answer the same question twice and the
  -- two rounds can be compared. Answers carry the round they were given in.
  answer_round integer not null default 1,
  stopped_at timestamptz null,
  translations jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

-- Added ahead of the policies below, which read answer_seconds: on a database
-- created before timing existed the policy would otherwise be built against a
-- column that is not there yet.
alter table public.questions
  add column if not exists prepare_seconds integer null,
  add column if not exists answer_seconds integer null,
  add column if not exists max_pins integer null,
  add column if not exists choices text[] not null default '{}'::text[],
  add column if not exists sentence_mode boolean not null default false,
  add column if not exists share_screenshot boolean not null default true,
  -- 討論板 only. Which kinds of card the class may put on the board: any of
  -- 'text', 'link', 'image', 'file', 'audio'. Empty means the screen was
  -- dispatched with nothing to answer, which is the plain 派送畫面 it has
  -- always been — the board is the same dispatch with replies switched on.
  add column if not exists board_formats text[] not null default '{}'::text[],
  -- How many cards one student may put up. Null is the infinity option, and is
  -- the reason this is nullable rather than a large number: the presenter picks
  -- 1, 2, 3, 5 or ∞, and ∞ has to mean it.
  add column if not exists board_max_posts integer null,
  -- When the class could see each other's cards. Normally set the moment the
  -- board is dispatched, because a wall everyone can see is what a wall is for.
  -- Null means the presenter asked for 自行作答: each student sees only their
  -- own until the board is opened. Reversible in both directions — a presenter
  -- may want the class to think alone first and then look, or to share from the
  -- start and then close it again to settle everyone down.
  add column if not exists board_revealed_at timestamptz null,
  add column if not exists camera_gesture_map text[] not null default '{}'::text[],
  add column if not exists camera_result jsonb null,
  add column if not exists camera_published_at timestamptz null,
  add column if not exists answer_round integer not null default 1;

alter table public.questions drop constraint if exists questions_board_max_posts_check;
alter table public.questions
  add constraint questions_board_max_posts_check
  check (board_max_posts is null or board_max_posts between 1 and 50);

-- The base table above only runs on a fresh database, so an existing one keeps
-- whatever list of types it was created with. Replacing the constraint outright
-- is how a new question type actually reaches a project already in use.
alter table public.questions drop constraint if exists questions_type_check;
alter table public.questions
  add constraint questions_type_check check (type in (
    'send_screen', 'poll', 'multiple_choice', 'true_false', 'short_answer',
    'pronunciation', 'oral_response', 'custom_quiz', 'file_upload', 'drawing',
    'hotspot', 'ordering', 'matching', 'board', 'camera_poll', 'rating'
  ));

alter table public.questions drop constraint if exists questions_rating_shape_check;
alter table public.questions add constraint questions_rating_shape_check check (
  type <> 'rating' or (
    options = '["1","2","3","4","5","6","7","8","9","10"]'::jsonb
    and not allow_multiple and correct_answer is null and cardinality(correct_answers) = 0
  )
);

alter table public.questions drop constraint if exists questions_camera_result_check;
alter table public.questions add constraint questions_camera_result_check check (
  camera_result is null or (
    jsonb_typeof(camera_result) = 'object'
    and jsonb_typeof(camera_result -> 'counts') = 'array'
    and jsonb_typeof(camera_result -> 'unknownCount') = 'number'
    and jsonb_typeof(camera_result -> 'totalDetected') = 'number'
  )
);

do $mig$ begin
  alter table public.questions
    add constraint questions_prepare_seconds_check
    check (prepare_seconds is null or prepare_seconds between 5 and 300);
exception when duplicate_object then null; end $mig$;

do $mig$ begin
  alter table public.questions
    add constraint questions_answer_seconds_check
    check (answer_seconds is null or answer_seconds between 5 and 600);
exception when duplicate_object then null; end $mig$;

alter table public.sessions
  drop constraint if exists sessions_current_question_id_fkey;

alter table public.sessions
  add constraint sessions_current_question_id_fkey
  foreign key (current_question_id) references public.questions(id)
  on delete set null;

alter table public.sessions
  add column if not exists board_question_id uuid null;

alter table public.sessions
  drop constraint if exists sessions_board_question_id_fkey;

alter table public.sessions
  add constraint sessions_board_question_id_fkey
  foreign key (board_question_id) references public.questions(id)
  on delete set null;

create table if not exists public.answers (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  question_id uuid not null references public.questions(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  participant_name text not null,
  answer_value text null,
  answer_values text[] null,
  answer_text text null,
  is_correct boolean null,
  submitted_at timestamptz not null default now(),
  round integer not null default 1,
  unique (question_id, participant_id, round)
);

create table if not exists public.audio_responses (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  question_id uuid not null references public.questions(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  participant_name text not null,
  storage_path text not null unique,
  mime_type text not null,
  duration_ms integer not null check (duration_ms between 250 and 180000),
  file_size integer not null check (file_size between 1 and 10485760),
  analysis_status text not null default 'pending' check (analysis_status in ('pending', 'success', 'failed')),
  detected_language text null,
  transcript text null,
  score integer null check (score between 0 and 100),
  analysis_json jsonb null,
  error_message text null,
  submitted_at timestamptz not null default now(),
  analyzed_at timestamptz null,
  unique (question_id, participant_id)
);

create table if not exists public.shared_files (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  name text not null,
  mime_type text not null,
  file_size bigint not null check (file_size between 1 and 209715200),
  storage_path text not null unique,
  created_at timestamptz not null default now()
);
create index if not exists shared_files_session_idx on public.shared_files (session_id, created_at);

create table if not exists public.file_responses (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  question_id uuid not null references public.questions(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  participant_name text not null,
  name text not null,
  mime_type text not null,
  file_size bigint not null check (file_size between 1 and 209715200),
  storage_path text not null unique,
  analysis_status text not null default 'pending'
    check (analysis_status in ('pending', 'analyzing', 'success', 'failed', 'unsupported')),
  analysis_json jsonb null,
  error_message text null,
  submitted_at timestamptz not null default now(),
  analyzed_at timestamptz null
);
-- Points a presenter hands out by tapping + beside a name. Separate from the
-- participation score, which is arithmetic over what the class actually did and
-- has to stay reproducible; this is the teacher's own judgement and belongs in
-- its own column. Stored per award rather than as a total so a mistaken tap can
-- be traced, and so the report can show what the points were for.
create table if not exists public.participant_points (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  points integer not null default 1 check (points between 1 and 10),
  created_at timestamptz not null default now()
);

create index if not exists participant_points_session_idx on public.participant_points (session_id, participant_id);

-- Cards on a 討論板. One row is one thing a student put on the wall: a note, a
-- link, a photograph, a file or a recording.
--
-- Deliberately not folded into file_responses or audio_responses, which already
-- hold student uploads. Those two are homework: one submission per student per
-- question (audio_responses enforces it with a unique key), private to the
-- presenter, and carrying an AI marking pipeline. A wall is the opposite on
-- every count — several cards per student, read by the whole class, and nothing
-- to mark. Reusing them would have meant weakening the parts that make them
-- right for what they already do.
create table if not exists public.board_posts (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  question_id uuid not null references public.questions(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  participant_name text not null,
  kind text not null check (kind in ('text', 'link', 'image', 'file', 'audio', 'drawing')),
  -- The words on the card: the note itself, or the caption under a photograph.
  body text null,
  url text null,
  storage_path text null,
  mime_type text null,
  file_size bigint null check (file_size is null or file_size between 1 and 209715200),
  duration_ms integer null check (duration_ms is null or duration_ms between 250 and 300000),
  -- A reply to another card. Replies do not count against the per-student
  -- limit: that limit is how many contributions to the topic one student may
  -- make, and a class where answering someone costs you your own card is not a
  -- discussion. Replies are only possible after the board is revealed, because
  -- before that there is nothing to reply to.
  reply_to uuid null references public.board_posts(id) on delete cascade,
  -- Whether the class saw a name on this card, decided when it was written.
  -- Kept per row rather than read from the session, so turning anonymity off
  -- later cannot retroactively put names on cards written under it.
  anonymous_at_display boolean not null default true,
  -- The student took their own card back down. Kept rather than deleted so the
  -- report still shows it was written, and so the per-student count cannot be
  -- reset by deleting and reposting.
  deleted_at timestamptz null,
  -- The student corrected their own card. Recorded so the wall can say a card
  -- was changed after the class read it, rather than quietly showing different
  -- words to whoever looks next.
  edited_at timestamptz null,
  -- The presenter took it down for everyone.
  hidden_at timestamptz null,
  -- The presenter pushed it to the front of the wall.
  pinned_at timestamptz null,
  created_at timestamptz not null default now()
);

alter table public.board_posts drop constraint if exists board_posts_kind_check;
alter table public.board_posts
  add constraint board_posts_kind_check
  check (kind in ('text', 'link', 'image', 'file', 'audio', 'drawing'));

create index if not exists board_posts_question_idx on public.board_posts (question_id, created_at);
create index if not exists board_posts_participant_idx on public.board_posts (question_id, participant_id);
create index if not exists board_posts_reply_idx on public.board_posts (reply_to);

-- Who liked what. One row per student per card per emoji, so the primary key
-- does the de-duplication and a second tap is an ordinary delete.
create table if not exists public.board_reactions (
  post_id uuid not null references public.board_posts(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  session_id uuid not null references public.sessions(id) on delete cascade,
  emoji text not null check (char_length(emoji) between 1 and 8),
  created_at timestamptz not null default now(),
  primary key (post_id, participant_id, emoji)
);

create index if not exists board_reactions_session_idx on public.board_reactions (session_id);

create table if not exists public.question_keys (
  question_id uuid primary key references public.questions(id) on delete cascade,
  session_id uuid not null references public.sessions(id) on delete cascade,
  -- The correct sequence, or the correct right-hand item for each left-hand
  -- one, in the order the left-hand items are stored on the question.
  correct_values text[] not null default '{}'::text[],
  created_at timestamptz not null default now()
);

create index if not exists file_responses_question_idx on public.file_responses (question_id, submitted_at);

create table if not exists public.ai_summaries (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  question_id uuid null references public.questions(id) on delete cascade,
  type text not null check (type in ('screen_preview', 'short_answer_summary', 'question_analysis', 'exit_ticket_summary')),
  input_json jsonb not null default '{}'::jsonb,
  output_json jsonb not null default '{}'::jsonb,
  status text not null check (status in ('success', 'failed')),
  created_at timestamptz not null default now()
);

create table if not exists public.exit_tickets (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  participant_name text not null,
  most_useful text not null default '',
  still_confused text not null default '',
  understanding_score int null check (understanding_score between 1 and 5),
  engagement_score int null check (engagement_score between 1 and 5),
  next_suggestion text not null default '',
  response_text text null,
  rating int null check (rating between 1 and 5),
  submitted_at timestamptz not null default now(),
  unique (session_id, participant_id)
);

create table if not exists public.shared_contents (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  body text null,
  url text null,
  created_at timestamptz not null default now(),
  constraint shared_contents_has_content check (
    nullif(btrim(coalesce(body, '')), '') is not null
    or nullif(btrim(coalesce(url, '')), '') is not null
  )
);

create table if not exists public.quizzes (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  question_id uuid not null unique references public.questions(id) on delete cascade,
  title text not null,
  direction text not null,
  requested_count integer null check (requested_count between 1 and 10),
  requested_type text not null check (requested_type in ('random', 'multiple_choice', 'fill_blank', 'short_answer')),
  total_points integer not null default 100 check (total_points = 100),
  created_at timestamptz not null default now()
);

create table if not exists public.quiz_items (
  id uuid primary key default gen_random_uuid(),
  quiz_id uuid not null references public.quizzes(id) on delete cascade,
  position integer not null check (position between 1 and 10),
  type text not null check (type in ('multiple_choice', 'fill_blank', 'short_answer')),
  prompt_text text not null check (char_length(prompt_text) between 1 and 2000),
  options jsonb not null default '[]'::jsonb,
  points integer not null check (points between 1 and 100),
  translations jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (quiz_id, position)
);

create table if not exists public.quiz_item_keys (
  item_id uuid primary key references public.quiz_items(id) on delete cascade,
  accepted_answers text[] not null default '{}'::text[],
  rubric text not null default '',
  created_at timestamptz not null default now()
);

create table if not exists public.quiz_attempts (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  question_id uuid not null references public.questions(id) on delete cascade,
  quiz_id uuid not null references public.quizzes(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  participant_name text not null,
  status text not null default 'grading' check (status in ('grading', 'graded', 'failed')),
  total_score numeric(6,2) null check (total_score between 0 and 100),
  max_score integer not null default 100 check (max_score = 100),
  feedback jsonb null,
  error_message text null,
  submitted_at timestamptz not null default now(),
  graded_at timestamptz null,
  unique (question_id, participant_id)
);

create table if not exists public.quiz_item_answers (
  id uuid primary key default gen_random_uuid(),
  attempt_id uuid not null references public.quiz_attempts(id) on delete cascade,
  item_id uuid not null references public.quiz_items(id) on delete cascade,
  answer_text text null check (coalesce(char_length(answer_text), 0) <= 4000),
  answer_values text[] null,
  score numeric(6,2) null check (score >= 0),
  feedback jsonb null,
  created_at timestamptz not null default now(),
  unique (attempt_id, item_id)
);

create table if not exists public.caption_segments (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  language text not null check (char_length(language) between 2 and 20),
  source_language text not null check (char_length(source_language) between 2 and 20),
  text text not null check (char_length(btrim(text)) between 1 and 4000),
  is_translation boolean not null default false,
  started_at timestamptz null,
  ended_at timestamptz null,
  created_at timestamptz not null default now()
);

create index if not exists shared_contents_session_created_idx
  on public.shared_contents (session_id, created_at desc);
create index if not exists caption_segments_session_created_idx
  on public.caption_segments (session_id, created_at);

create table if not exists public.session_events (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.sessions(id) on delete cascade,
  event_type text not null check (event_type in ('lottery', 'lottery_result', 'buzzer')),
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists session_events_session_type_created_idx
  on public.session_events (session_id, event_type, created_at desc);

create index if not exists ai_summaries_question_id_idx on public.ai_summaries (question_id);
create index if not exists ai_summaries_session_id_idx on public.ai_summaries (session_id);
create index if not exists answers_participant_id_idx on public.answers (participant_id);
create index if not exists answers_session_id_idx on public.answers (session_id);
create index if not exists audio_responses_session_id_idx on public.audio_responses (session_id);
create index if not exists audio_responses_question_id_idx on public.audio_responses (question_id);
create index if not exists audio_responses_participant_id_idx on public.audio_responses (participant_id);
create index if not exists exit_tickets_participant_id_idx on public.exit_tickets (participant_id);
create index if not exists messages_participant_id_idx on public.messages (participant_id);
create index if not exists messages_session_id_idx on public.messages (session_id);
create index if not exists questions_screenshot_id_idx on public.questions (screenshot_id);
create index if not exists questions_session_id_idx on public.questions (session_id);
create index if not exists screenshots_session_id_idx on public.screenshots (session_id);
create index if not exists sessions_current_question_id_idx on public.sessions (current_question_id);
create index if not exists quizzes_session_id_idx on public.quizzes (session_id);
create index if not exists quiz_items_quiz_id_idx on public.quiz_items (quiz_id, position);
create index if not exists quiz_attempts_question_id_idx on public.quiz_attempts (question_id, submitted_at);
create index if not exists quiz_attempts_participant_id_idx on public.quiz_attempts (participant_id, submitted_at);
create index if not exists quiz_attempts_quiz_id_idx on public.quiz_attempts (quiz_id, submitted_at);
create index if not exists quiz_attempts_session_id_idx on public.quiz_attempts (session_id, submitted_at);
create index if not exists quiz_item_answers_attempt_id_idx on public.quiz_item_answers (attempt_id);
create index if not exists quiz_item_answers_item_id_idx on public.quiz_item_answers (item_id);

create or replace function public.claim_buzzer(
  p_event_id uuid,
  p_session_id uuid,
  p_participant_id uuid
)
returns setof public.session_events
language sql
security invoker
set search_path = ''
as $$
  with winner as (
    select participant.id, participant.name
    from public.participants as participant
    where participant.id = p_participant_id
      and participant.session_id = p_session_id
  ),
  claimed as (
    update public.session_events as event
    set payload = event.payload || jsonb_build_object(
      'winner_id', winner.id,
      'winner_name', winner.name,
      'accepting', false,
      'finalized', true,
      'finalized_at', now(),
      'duration_ms', 6000
    )
    from winner
    where event.id = p_event_id
      and event.session_id = p_session_id
      and event.event_type = 'buzzer'
      and coalesce((event.payload ->> 'accepting')::boolean, false) = true
      and coalesce((event.payload ->> 'finalized')::boolean, false) = false
      and coalesce((event.payload ->> 'cancelled')::boolean, false) = false
      and (event.payload ->> 'expires_at')::timestamptz > now()
      and coalesce(event.payload -> 'candidate_ids', '[]'::jsonb) ? p_participant_id::text
    returning event.*
  )
  select * from claimed
  union all
  select event.*
  from public.session_events as event
  where event.id = p_event_id
    and event.session_id = p_session_id
    and event.event_type = 'buzzer'
    and not exists (select 1 from claimed)
  limit 1;
$$;

revoke all on function public.claim_buzzer(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.claim_buzzer(uuid, uuid, uuid) to service_role;

alter table public.sessions enable row level security;
alter table public.participants enable row level security;
alter table public.presenter_session_keys enable row level security;
alter table public.participant_session_keys enable row level security;
alter table public.messages enable row level security;
alter table public.screenshots enable row level security;
alter table public.questions enable row level security;
alter table public.answers enable row level security;
alter table public.audio_responses enable row level security;
alter table public.ai_summaries enable row level security;
alter table public.exit_tickets enable row level security;
alter table public.shared_contents enable row level security;
alter table public.caption_segments enable row level security;
alter table public.session_events enable row level security;
alter table public.quizzes enable row level security;
alter table public.quiz_items enable row level security;
alter table public.quiz_item_keys enable row level security;
alter table public.quiz_attempts enable row level security;
alter table public.quiz_item_answers enable row level security;
alter table public.shared_files enable row level security;
alter table public.board_posts enable row level security;
alter table public.board_reactions enable row level security;
alter table public.participant_points enable row level security;
alter table public.question_keys enable row level security;
alter table public.file_responses enable row level security;

drop policy if exists "mvp read sessions" on public.sessions;
create policy "mvp read sessions" on public.sessions for select using (true);
revoke insert on public.sessions from anon, authenticated;

drop policy if exists "mvp read participants" on public.participants;
create policy "mvp read participants" on public.participants for select using (true);
drop policy if exists "join active sessions" on public.participants;
create policy "join active sessions" on public.participants for insert
to anon, authenticated
with check (
  exists (
    select 1 from public.sessions
    where sessions.id = participants.session_id and sessions.status = 'active'
  )
  and char_length(btrim(name)) between 1 and 80
  and char_length(device_id) between 1 and 200
);
-- Read like the rest of a session's data, which the roster window and the report
-- both load directly. The matching grant is in the block near the end of this
-- file, which revokes everything from anon first — a policy on its own grants
-- nothing, and a table left out of that block is readable by nobody.
drop policy if exists "mvp read participant points" on public.participant_points;
create policy "mvp read participant points" on public.participant_points for select using (true);

drop policy if exists "mvp read messages" on public.messages;
create policy "mvp read messages" on public.messages for select using (true);
drop policy if exists "send messages to active sessions" on public.messages;
create policy "send messages to active sessions" on public.messages for insert
to anon, authenticated
with check (
  exists (
    select 1 from public.sessions
    where sessions.id = messages.session_id and sessions.status = 'active'
      -- Switched off means switched off. A page left open on a phone, or one
      -- that missed the change, would otherwise keep writing into a table
      -- nobody is watching.
      and sessions.danmaku_enabled
  )
  and exists (
    select 1 from public.participants
    where participants.id = messages.participant_id
      and participants.session_id = messages.session_id
      and participants.name = messages.participant_name
  )
  and char_length(btrim(content)) between 1 and 180
);

-- A board card is readable by the class only once the presenter has revealed
-- the board. Enforced here rather than in the page, because 先遮後揭 stops
-- being worth anything the moment it is only a decision the client makes: a
-- student who reloads, or who looks at the network tab, would have the whole
-- wall. Before the reveal a student's own cards come back through
-- participant-action, which can prove who is asking; the presenter reads
-- everything through presenter-action on the service role, so the wall is
-- never hidden from the person running the class.
drop policy if exists "read a revealed board" on public.board_posts;
create policy "read a revealed board" on public.board_posts for select
to anon, authenticated
using (
  exists (
    select 1 from public.questions
    where questions.id = board_posts.question_id
      and questions.board_revealed_at is not null
  )
);

-- Both of these exist because a policy on board_posts cannot ask questions
-- about board_posts: the inner select is itself subject to the policy being
-- evaluated, and Postgres stops with "infinite recursion detected". A security
-- definer function runs as the owner and so is not re-checked. Neither returns
-- any content — one returns a count, the other a yes or no about whether a
-- card exists — so running them with the owner's rights gives nothing away.
create or replace function public.board_card_count(target_question uuid, target_participant uuid)
returns integer
language sql
security definer
stable
set search_path = public
as $board$
  select count(*)::int from public.board_posts
  where question_id = target_question
    and participant_id = target_participant
    and reply_to is null
    -- Deleting gives the card back. The first version counted deleted cards so
    -- that nobody could delete their way past the limit, which turned out to
    -- punish the ordinary case: a student who posts, thinks better of it and
    -- wants to say it properly. The limit is there to stop one person filling
    -- the wall, and a card that is not on the wall is not filling it.
    and deleted_at is null
$board$;

create or replace function public.board_parent_exists(target_question uuid, target_parent uuid)
returns boolean
language sql
security definer
stable
set search_path = public
as $board$
  select exists (
    select 1 from public.board_posts
    where id = target_parent
      and question_id = target_question
      and reply_to is null
  )
$board$;

grant execute on function public.board_card_count(uuid, uuid) to anon, authenticated;
grant execute on function public.board_parent_exists(uuid, uuid) to anon, authenticated;

drop policy if exists "post to an open board" on public.board_posts;
create policy "post to an open board" on public.board_posts for insert
to anon, authenticated
with check (
  exists (
    select 1 from public.questions q
    join public.sessions s on s.id = q.session_id
    where q.id = board_posts.question_id
      and q.session_id = board_posts.session_id
      and q.type = 'board'
      and q.status = 'active'
      and s.status = 'active'
      -- Only the kinds of card this board was opened for — and only for cards.
      -- The format list says how a student may ANSWER the topic; answering a
      -- classmate is a different act and is always words. Applying it to both
      -- meant that on a board opened for 電繪 alone, every reply was refused:
      -- a reply is text, text was not on the list, and the class was told
      -- 貼文失敗 with nothing to do about it.
      and (
        board_posts.reply_to is not null
        or board_posts.kind = any (q.board_formats)
      )
      -- A reply is text, on a card on this same board, and only once the board
      -- has been revealed — there is nothing to answer before that.
      and (
        board_posts.reply_to is null
        or (
          board_posts.kind = 'text'
          and q.board_revealed_at is not null
          and public.board_parent_exists(board_posts.question_id, board_posts.reply_to)
        )
      )
      -- The per-student limit, counted here rather than trusted from the page.
      -- Deleting frees a slot; see board_card_count. Replies are not counted,
      -- because a class where answering someone costs you your own card is not
      -- a discussion.
      and (
        board_posts.reply_to is not null
        or q.board_max_posts is null
        or public.board_card_count(board_posts.question_id, board_posts.participant_id) < q.board_max_posts
      )
  )
  and exists (
    select 1 from public.participants
    where participants.id = board_posts.participant_id
      and participants.session_id = board_posts.session_id
      and participants.name = board_posts.participant_name
  )
  -- A card has to be something. Which field carries it depends on the kind.
  and (
    case board_posts.kind
      when 'text' then char_length(btrim(coalesce(board_posts.body, ''))) between 1 and 1000
      when 'link' then char_length(btrim(coalesce(board_posts.url, ''))) between 4 and 2000
      else char_length(coalesce(board_posts.storage_path, '')) > 0
    end
  )
);

drop policy if exists "read reactions on a revealed board" on public.board_reactions;
create policy "read reactions on a revealed board" on public.board_reactions for select
to anon, authenticated
using (
  exists (
    select 1 from public.board_posts p
    join public.questions q on q.id = p.question_id
    where p.id = board_reactions.post_id and q.board_revealed_at is not null
  )
);

drop policy if exists "mvp read screenshots" on public.screenshots;
create policy "mvp read screenshots" on public.screenshots for select using (true);

drop policy if exists "mvp read questions" on public.questions;
create policy "mvp read questions" on public.questions for select using (true);

drop policy if exists "read dispatched quizzes" on public.quizzes;
create policy "read dispatched quizzes" on public.quizzes for select
to anon, authenticated
using (
  exists (
    select 1 from public.questions
    where questions.id = quizzes.question_id
      and questions.session_id = quizzes.session_id
  )
);

drop policy if exists "read dispatched quiz items" on public.quiz_items;
create policy "read dispatched quiz items" on public.quiz_items for select
to anon, authenticated
using (
  exists (
    select 1 from public.quizzes
    join public.questions on questions.id = quizzes.question_id
    where quizzes.id = quiz_items.quiz_id
  )
);

drop policy if exists "mvp read answers" on public.answers;
create policy "mvp read answers" on public.answers for select using (true);
drop policy if exists "answer active questions" on public.answers;
drop policy if exists "valid rating answers" on public.answers;
create policy "valid rating answers" on public.answers as restrictive for insert
to anon, authenticated with check (
  not exists (select 1 from public.questions where questions.id = answers.question_id and questions.type = 'rating')
  or (answer_value in ('1','2','3','4','5','6','7','8','9','10')
    and answer_values is null and answer_text is null and is_correct is null)
);
create policy "answer active questions" on public.answers for insert
to anon, authenticated
with check (
  exists (
    select 1 from public.sessions
    where sessions.id = answers.session_id and sessions.status = 'active'
  )
  and exists (
    select 1 from public.questions
    where questions.id = answers.question_id
      and questions.session_id = answers.session_id
      and questions.status = 'active'
      and questions.type <> 'custom_quiz'
      and questions.answer_round = answers.round
      -- Three seconds of grace for the round trip on school wifi. Without it a
      -- student who taps at 29.8s is rejected at 30.2s, their answer vanishes,
      -- and the teacher sees a bug rather than a deadline. It is never shown:
      -- the grace quietly rescues an answer sent just before the deadline
      -- rather than advertising itself as extra time.
      and (
        questions.answer_seconds is null
        or questions.started_at is null
        or now() <= questions.started_at + make_interval(secs => questions.answer_seconds + 3)
      )
  )
  and exists (
    select 1 from public.participants
    where participants.id = answers.participant_id
      and participants.session_id = answers.session_id
      and participants.name = answers.participant_name
  )
  and is_correct is null
  and coalesce(char_length(answer_value), 0) <= 500
  and coalesce(char_length(answer_text), 0) <= 1000
  and coalesce(array_length(answer_values, 1), 0) <= 20
  and not exists (
    select 1
    from unnest(coalesce(answer_values, '{}'::text[])) as submitted_value
    where char_length(submitted_value) > 500
  )
);
drop policy if exists "mvp read ai summaries" on public.ai_summaries;
create policy "mvp read ai summaries" on public.ai_summaries for select using (true);
revoke insert on public.ai_summaries from anon, authenticated;

drop policy if exists "mvp read exit tickets" on public.exit_tickets;
create policy "mvp read exit tickets" on public.exit_tickets for select using (true);
drop policy if exists "submit exit tickets to active sessions" on public.exit_tickets;
create policy "submit exit tickets to active sessions" on public.exit_tickets for insert
to anon, authenticated
with check (
  exists (
    select 1 from public.sessions
    where sessions.id = exit_tickets.session_id
      and sessions.status = 'active'
      and sessions.exit_ticket_prompt is not null
  )
  and exists (
    select 1 from public.participants
    where participants.id = exit_tickets.participant_id
      and participants.session_id = exit_tickets.session_id
      and participants.name = exit_tickets.participant_name
  )
  and coalesce(char_length(response_text), 0) <= 2000
);

drop policy if exists "public read shared contents" on public.shared_contents;
create policy "public read shared contents" on public.shared_contents for select to anon, authenticated using (true);
drop policy if exists "public read shared files" on public.shared_files;
create policy "public read shared files" on public.shared_files for select to anon, authenticated using (true);
drop policy if exists "public read caption segments" on public.caption_segments;
create policy "public read caption segments" on public.caption_segments for select to anon, authenticated using (true);
drop policy if exists "public read session events" on public.session_events;
create policy "public read session events" on public.session_events for select to anon, authenticated using (true);

revoke all on all tables in schema public from anon, authenticated;

-- Do not rely on the project's automatic Data API grants. Some projects
-- create tables without service_role privileges. Reapplying this is safe for
-- existing classrooms and grants nothing new to browser roles.
grant usage on schema public to service_role;
grant select, insert, update, delete on table
  public.sessions, public.participants, public.presenter_session_keys,
  public.participant_session_keys, public.messages, public.screenshots,
  public.questions, public.answers, public.audio_responses, public.shared_files,
  public.file_responses, public.participant_points, public.board_posts,
  public.board_reactions, public.question_keys, public.ai_summaries,
  public.exit_tickets, public.shared_contents, public.quizzes, public.quiz_items,
  public.quiz_item_keys, public.quiz_attempts, public.quiz_item_answers,
  public.caption_segments, public.session_events to service_role;
grant select on public.sessions, public.screenshots, public.questions, public.ai_summaries,
  public.shared_contents, public.session_events, public.caption_segments,
  public.quizzes, public.quiz_items, public.shared_files, public.participant_points to anon, authenticated;
grant select, insert on public.participants to anon, authenticated;
grant select, insert on public.messages, public.answers, public.exit_tickets to anon, authenticated;
-- A card is written straight from the page, the way a danmaku message is, so
-- it appears on the wall the instant it is sent. Taking one down, and liking
-- one, go through participant-action instead: those need to know WHICH student
-- is asking, and a policy cannot tell — it can only check that the row names
-- somebody who is in this session.
grant select, insert on public.board_posts to anon, authenticated;
grant select on public.board_reactions to anon, authenticated;
grant all on public.board_posts, public.board_reactions to service_role;

revoke all on public.participant_session_keys, public.audio_responses, public.file_responses, public.quiz_item_keys,
  public.quiz_attempts, public.quiz_item_answers, public.question_keys from public, anon, authenticated;
grant all on public.participant_session_keys, public.audio_responses, public.shared_files, public.file_responses, public.quizzes, public.quiz_items,
  public.quiz_item_keys, public.quiz_attempts, public.quiz_item_answers, public.question_keys to service_role;

do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'sessions'
  ) then
    alter publication supabase_realtime add table public.sessions;
  end if;
end $$;
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'participants'
  ) then
    alter publication supabase_realtime add table public.participants;
  end if;
end $$;
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'participant_points'
  ) then
    alter publication supabase_realtime add table public.participant_points;
  end if;
end $$;
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'messages'
  ) then
    alter publication supabase_realtime add table public.messages;
  end if;
end $$;
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'board_posts'
  ) then
    alter publication supabase_realtime add table public.board_posts;
  end if;
end $$;
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'board_reactions'
  ) then
    alter publication supabase_realtime add table public.board_reactions;
  end if;
end $$;
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'screenshots'
  ) then
    alter publication supabase_realtime add table public.screenshots;
  end if;
end $$;
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'questions'
  ) then
    alter publication supabase_realtime add table public.questions;
  end if;
end $$;
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'answers'
  ) then
    alter publication supabase_realtime add table public.answers;
  end if;
end $$;
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'ai_summaries'
  ) then
    alter publication supabase_realtime add table public.ai_summaries;
  end if;
end $$;
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'exit_tickets'
  ) then
    alter publication supabase_realtime add table public.exit_tickets;
  end if;
end $$;
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'shared_contents'
  ) then
    alter publication supabase_realtime add table public.shared_contents;
  end if;
end $$;
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'session_events'
  ) then
    alter publication supabase_realtime add table public.session_events;
  end if;
end $$;
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'caption_segments'
  ) then
    alter publication supabase_realtime add table public.caption_segments;
  end if;
end $$;
do $$ begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'shared_files'
  ) then
    alter publication supabase_realtime add table public.shared_files;
  end if;
end $$;


-- Columns introduced by later migrations. `create table if not exists` above does
-- nothing when the table already exists, so without these an existing project
-- never gains them however many times this file is applied.

alter table public.answers
  add column if not exists answer_values text[] null,
  add column if not exists round integer not null default 1;

-- One answer per student per question BECOMES one per round. Dropping the old
-- constraint by its generated name is safe: it is what Postgres called the
-- inline `unique (question_id, participant_id)` on this table.
--
-- This has to sit down here, below the table, and not beside the question-type
-- migration it was written next to. Up there it ran before `create table
-- public.answers`, so on a project that did not have the table yet it raised
-- 42P01 — and the whole file is one transaction, so every table it had already
-- made was rolled back. A brand new project came out of a successful-looking
-- deployment with nothing in it at all.
do $mig$ begin
  alter table public.answers drop constraint if exists answers_question_id_participant_id_key;
  alter table public.answers
    add constraint answers_question_participant_round_key
    unique (question_id, participant_id, round);
exception when duplicate_table or duplicate_object then null; end $mig$;

alter table public.exit_tickets
  add column if not exists response_text text null,
  add column if not exists rating int null;

alter table public.questions
  add column if not exists allow_multiple boolean not null default false,
  add column if not exists correct_answers text[] not null default '{}'::text[],
  add column if not exists prompt_text text null,
  add column if not exists translations jsonb not null default '{}'::jsonb;

alter table public.sessions
  add column if not exists exit_ticket_prompt text null,
  add column if not exists exit_ticket_category text null,
  add column if not exists exit_ticket_response_type text null,
  add column if not exists captions_enabled boolean not null default false,
  add column if not exists caption_status text not null default 'idle'
    check (caption_status in ('idle', 'starting', 'live', 'error')),
  add column if not exists caption_source_language text not null default 'zh-tw',
  add column if not exists caption_display_language text not null default 'zh-tw',
  add column if not exists interpretation_enabled boolean not null default false,
  add column if not exists interpretation_languages text[] not null default '{}'::text[],
  add column if not exists caption_started_at timestamptz,
  add column if not exists interpretation_audio_enabled boolean not null default false,
  add column if not exists recording_enabled boolean not null default false,
  add column if not exists caption_font_size integer not null default 32,
  add column if not exists caption_font_bold boolean not null default true,
  add column if not exists exit_ticket_prompt_en text,
  add column if not exists caption_position text not null default 'bottom';

-- Defaults that changed after the column already existed. `add column if not
-- exists` above leaves an existing column exactly as it was, so a project that
-- has been deployed once would keep handing out the old value forever.
alter table public.sessions
  alter column caption_font_size set default 32;

-- Tracks how long a student had the class page in the background. Added here
-- rather than only in the table above so a project deployed earlier gains it.
alter table public.participants
  add column if not exists unfocused_ms bigint not null default 0,
  add column if not exists focus_streak_ms bigint not null default 0,
  add column if not exists removed_at timestamptz null,
  -- Set when the student asks to be called on, cleared when the presenter
  -- acknowledges it. A timestamp rather than a flag so the class list can put
  -- the longest-waiting hand first.
  add column if not exists hand_raised_at timestamptz null;

-- Students may now correct a card instead of withdrawing it, which cost them
-- one of their allotted cards.
alter table public.board_posts
  add column if not exists edited_at timestamptz null;

-- Accumulating a column cannot be expressed through the REST API, and reading
-- then writing would lose concurrent heartbeats.
create or replace function public.bump_participant_presence(
  target_id uuid,
  unfocused_delta bigint,
  focus_streak bigint default 0
)
returns void
language sql
security definer
set search_path = public
as $$
  update public.participants
  set last_seen_at = now(),
      unfocused_ms = unfocused_ms + greatest(unfocused_delta, 0)
        -- A silence far longer than the heartbeat interval means the page was
        -- not running at all — closed, or on a sleeping device — and a page
        -- that is not running cannot report the time it was away.
        --
        -- That absence used to live only in the gap between last_seen_at and
        -- now, which is a live reading and nothing more: the first heartbeat
        -- back moved last_seen_at to the present and the whole absence
        -- vanished. A student who shut the tab for twenty minutes and came
        -- back looked exactly like one who never left. Folding it in here is
        -- what makes it survive their return, and it cannot double count —
        -- whatever the client did manage to measure is taken off first.
        + case
            when now() - last_seen_at > interval '90 seconds' then
              greatest(
                extract(epoch from (now() - last_seen_at)) * 1000
                  - greatest(unfocused_delta, 0),
                0
              )::bigint
            else 0
          end,
      -- The client reports its current unbroken stretch, which resets to zero
      -- when the student leaves; keeping the largest is what "was focused for
      -- ten minutes at a time" means.
      focus_streak_ms = greatest(focus_streak_ms, greatest(focus_streak, 0))
  where id = target_id;
$$;


insert into storage.buckets (id, name, public)
values ('interact-screenshots', 'interact-screenshots', true)
on conflict (id) do update set public = excluded.public;

insert into storage.buckets (id, name, public)
values ('interact-files', 'interact-files', true)
on conflict (id) do update set public = excluded.public;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('interact-recordings', 'interact-recordings', false, 10485760, array['audio/wav']::text[])
on conflict (id) do update set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- PostgREST answers from a cached copy of the schema, so a column added above is
-- invisible until it reloads — the app would keep reporting PGRST204 for a column
-- that already exists.
-- Public invalidation hints contain IDs only, never answers or AI content.
-- Keep legacy publications for installed presenters and unmigrated browsers.
create or replace function public.notify_classroom_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare row_data jsonb;
begin
  if TG_TABLE_NAME = 'participants' and TG_OP = 'UPDATE' then
    if (to_jsonb(OLD) - array['last_seen_at','unfocused_ms','focus_streak_ms'])
      is not distinct from (to_jsonb(NEW) - array['last_seen_at','unfocused_ms','focus_streak_ms']) then
      return null;
    end if;
  end if;
  if TG_OP = 'DELETE' then row_data := to_jsonb(OLD); else row_data := to_jsonb(NEW); end if;
  perform realtime.send(jsonb_build_object('table', TG_TABLE_NAME, 'eventType', TG_OP,
    'id', row_data->>'id', 'session_id', row_data->>'session_id'),
    'change:' || TG_TABLE_NAME, 'classroom-changes:' || (row_data->>'session_id'), false);
  return null;
end;
$$;
revoke all on function public.notify_classroom_change() from public, anon, authenticated;

do $$
declare t text;
begin
  foreach t in array array['questions','screenshots','ai_summaries','shared_contents','session_events','participants'] loop
    execute format('drop trigger if exists classroom_change_broadcast on public.%I', t);
    execute format('create trigger classroom_change_broadcast after insert or update or delete on public.%I for each row execute function public.notify_classroom_change()', t);
  end loop;
end;
$$;
-- Advertise support only after all notification triggers exist.
alter table public.sessions add column if not exists classroom_sync_version integer not null default 1;
notify pgrst, 'reload schema';
alter table public.questions add column if not exists repeat_root_id uuid references public.questions(id) on delete set null;
alter table public.questions add column if not exists repeat_number integer not null default 1;
alter table public.questions add column if not exists repeat_request_id uuid unique;
alter table public.questions add column if not exists assignment_audience uuid[];

create or replace function public.capture_assignment_audience() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if NEW.assignment_audience is null then
    select coalesce(array_agg(id), '{}'::uuid[]) into NEW.assignment_audience
    from public.participants where session_id=NEW.session_id and removed_at is null
      and last_seen_at >= now()-interval '90 seconds';
  end if;
  return NEW;
end; $$;
revoke all on function public.capture_assignment_audience() from public, anon, authenticated;
drop trigger if exists capture_assignment_audience on public.questions;
create trigger capture_assignment_audience before insert on public.questions
for each row execute function public.capture_assignment_audience();

create or replace function public.repeat_assignment(target_session uuid, target_question uuid, request_id uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype; source public.questions%rowtype;
  quiz public.quizzes%rowtype; item public.quiz_items%rowtype;
  old_quiz uuid; old_item uuid; new_quiz uuid;
begin
  perform 1 from public.sessions where id=target_session and status='active' for update;
  if not found then raise exception '課堂已結束。'; end if;
  select * into q from public.questions where session_id=target_session and repeat_request_id=request_id;
  if found then return to_jsonb(q); end if;
  select * into source from public.questions where id=target_question and session_id=target_session;
  if not found then raise exception '找不到題目。'; end if;
  if source.type='camera_poll' then raise exception '相機作答請重新拍攝。'; end if;
  q:=source;
  q.id:=gen_random_uuid(); q.repeat_request_id:=request_id;
  q.repeat_root_id:=coalesce(source.repeat_root_id,source.id);
  select coalesce(max(greatest(repeat_number,answer_round)),1)+1 into q.repeat_number from public.questions
    where id=q.repeat_root_id or repeat_root_id=q.repeat_root_id;
  select title into q.title from public.questions where id=q.repeat_root_id;
  q.title:=coalesce(q.title,source.title) || '（第' || q.repeat_number || '輪）';
  q.status:='active'; q.answer_round:=1; q.created_at:=now(); q.started_at:=now(); q.stopped_at:=null;
  q.assignment_audience:=null;
  if q.board_revealed_at is not null then q.board_revealed_at:=now(); end if;
  if source.type <> 'send_screen' then
    update public.questions set status='stopped',stopped_at=now()
      where session_id=target_session and status='active' and type<>'board';
  end if;
  insert into public.questions select q.* returning * into q;
  insert into public.question_keys(question_id,session_id,correct_values)
    select q.id,target_session,correct_values from public.question_keys where question_id=source.id;
  if q.type='custom_quiz' then
    select * into quiz from public.quizzes where question_id=source.id;
    if not found or not exists(select 1 from public.quiz_items where quiz_id=quiz.id) then
      raise exception '測驗尚未出題完成，請稍後重試。';
    end if;
    old_quiz:=quiz.id; quiz.id:=gen_random_uuid(); new_quiz:=quiz.id;
    quiz.question_id:=q.id; quiz.created_at:=now();
    insert into public.quizzes select quiz.*;
    for item in select * from public.quiz_items where quiz_id=old_quiz order by position loop
      old_item:=item.id; item.id:=gen_random_uuid(); item.quiz_id:=new_quiz; item.created_at:=now();
      insert into public.quiz_items select item.*;
      insert into public.quiz_item_keys(item_id,accepted_answers,rubric)
        select item.id,accepted_answers,rubric from public.quiz_item_keys where item_id=old_item;
    end loop;
  end if;
  update public.sessions set current_question_id=case when q.type='send_screen'
      then coalesce((select id from public.questions where session_id=target_session and status='active'
        and type not in ('send_screen','board') order by created_at desc limit 1),q.id) else q.id end,
    board_question_id=case when q.type='board' then q.id else board_question_id end where id=target_session;
  return to_jsonb(q);
end; $$;
revoke all on function public.repeat_assignment(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.repeat_assignment(uuid,uuid,uuid) to service_role;

create or replace function public.assignment_progress(target_session uuid, target_question uuid)
returns jsonb language sql security invoker set search_path = '' as $$
  with q as (select * from public.questions where id=target_question and session_id=target_session),
  submitted as (
    select a.participant_id from public.answers a join q on q.id=a.question_id where a.round=q.answer_round
    union select a.participant_id from public.audio_responses a join q on q.id=a.question_id
    union select a.participant_id from public.file_responses a join q on q.id=a.question_id
    union select a.participant_id from public.quiz_attempts a join q on q.id=a.question_id
  )
  select jsonb_build_object('questionId',q.id,'status',q.status,'type',q.type,'round',q.repeat_number,
    'expectedIds',coalesce((select jsonb_agg(p.id) from public.participants p where p.session_id=target_session
      and p.removed_at is null and (p.id=any(q.assignment_audience) or (q.assignment_audience is null and p.joined_at<=q.created_at)
        or p.joined_at between q.created_at and coalesce(q.stopped_at,now()) or p.id in(select participant_id from submitted))), '[]'::jsonb),
    'submittedIds',coalesce((select jsonb_agg(participant_id) from submitted),'[]'::jsonb)) from q;
$$;
revoke all on function public.assignment_progress(uuid,uuid) from public,anon,authenticated;
grant execute on function public.assignment_progress(uuid,uuid) to service_role;
notify pgrst,'reload schema';

alter table public.questions add column if not exists written_grading boolean not null default false;

create table if not exists public.written_question_keys (
  question_id uuid primary key references public.questions(id) on delete cascade,
  rubric text not null,
  reference_answer text not null
);

create table if not exists public.written_answer_grades (
  answer_id uuid primary key references public.answers(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'graded', 'failed', 'reviewed')),
  score numeric(5,2) check (score between 0 and 100),
  feedback text not null default '',
  feedback_en text not null default '',
  updated_at timestamptz not null default clock_timestamp()
);

alter table public.written_question_keys enable row level security;
alter table public.written_answer_grades enable row level security;
revoke all on public.written_question_keys, public.written_answer_grades from public, anon, authenticated;
grant select, insert, update, delete on public.written_question_keys, public.written_answer_grades to service_role;

drop policy if exists "submit written assessments via function" on public.answers;
create policy "submit written assessments via function" on public.answers as restrictive for insert
to anon, authenticated with check (not exists (
  select 1 from public.questions where id = answers.question_id and written_grading
));

create or replace function public.copy_written_question_key() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  insert into public.written_question_keys(question_id, rubric, reference_answer)
  select NEW.id, rubric, reference_answer from public.written_question_keys where question_id = NEW.repeat_root_id;
  if not found then raise exception '找不到原題的評分標準。'; end if;
  return NEW;
end;
$$;
revoke all on function public.copy_written_question_key() from public, anon, authenticated;
drop trigger if exists copy_written_question_key on public.questions;
create trigger copy_written_question_key after insert on public.questions for each row
when (NEW.written_grading and NEW.repeat_root_id is not null)
execute function public.copy_written_question_key();

create or replace function public.publish_written_question(target_session uuid, target_question uuid, rubric_text text, reference_text text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype;
begin
  perform 1 from public.sessions where id = target_session and status = 'active' for update;
  if not found then raise exception '課堂已結束。'; end if;
  select * into q from public.questions where id = target_question and session_id = target_session
    and status = 'draft' and type = 'short_answer' and written_grading for update;
  if not found then raise exception '找不到待派送的問答題。'; end if;
  insert into public.written_question_keys values (q.id, rubric_text, reference_text);
  update public.questions set status = 'stopped', stopped_at = now()
    where session_id = target_session and status = 'active' and type <> 'board';
  update public.questions set status = 'active', started_at = now() where id = q.id returning * into q;
  update public.sessions set current_question_id = q.id where id = target_session;
  return to_jsonb(q);
end;
$$;

create or replace function public.submit_written_answer(target_session uuid, target_question uuid, target_participant uuid, target_round integer, response_text text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype;
  a public.answers%rowtype;
  student_name text;
  session_status text;
begin
  select status into session_status from public.sessions where id = target_session for share;
  if not found then return null; end if;
  select * into q from public.questions where id = target_question and session_id = target_session
    and type = 'short_answer' and written_grading for share;
  if not found then return null; end if;
  select name into student_name from public.participants where id = target_participant
    and session_id = target_session and removed_at is null;
  if not found then return null; end if;
  select * into a from public.answers where question_id = q.id and participant_id = target_participant and round = target_round;
  if found then return jsonb_build_object('answer', to_jsonb(a), 'created', false); end if;
  if q.status <> 'active' or q.answer_round <> target_round
    or session_status <> 'active'
    or now() > q.started_at + make_interval(secs => q.answer_seconds + 3)
    or response_text is null or char_length(trim(response_text)) not between 1 and 1000 then return null; end if;
  insert into public.answers(session_id, question_id, participant_id, participant_name, answer_text, round)
    values (target_session, q.id, target_participant, student_name, response_text, target_round)
    on conflict (question_id, participant_id, round) do nothing returning * into a;
  if not found then
    select * into a from public.answers where question_id = q.id and participant_id = target_participant and round = target_round;
    return jsonb_build_object('answer', to_jsonb(a), 'created', false);
  end if;
  insert into public.written_answer_grades(answer_id) values (a.id);
  return jsonb_build_object('answer', to_jsonb(a), 'created', true);
end;
$$;

revoke all on function public.publish_written_question(uuid, uuid, text, text),
  public.submit_written_answer(uuid, uuid, uuid, integer, text) from public, anon, authenticated;
grant execute on function public.publish_written_question(uuid, uuid, text, text),
  public.submit_written_answer(uuid, uuid, uuid, integer, text) to service_role;
notify pgrst, 'reload schema';

alter table public.questions add column if not exists target_participant_ids uuid[];
alter table public.questions add column if not exists hotspot_pins_paused boolean not null default false;

create schema if not exists interact_private;
grant usage on schema interact_private to anon, authenticated;

create or replace function interact_private.valid_group_member(target_session uuid, target_participant uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.participant_session_keys k
    join public.participants p on p.id = k.participant_id
    where p.id = target_participant and p.session_id = target_session and p.removed_at is null
      and k.token_hash = encode(sha256(convert_to(
        nullif(current_setting('request.headers', true), '')::jsonb ->> 'x-interact-participant-token',
        'UTF8'
      )), 'hex')
  );
$$;
revoke all on function interact_private.valid_group_member(uuid, uuid) from public;
grant execute on function interact_private.valid_group_member(uuid, uuid) to anon, authenticated;

drop policy if exists "answer assigned questions" on public.answers;
create policy "answer assigned questions" on public.answers as restrictive for insert
to anon, authenticated
with check (exists (
  select 1 from public.questions q
  where q.id = answers.question_id and q.session_id = answers.session_id
    and (q.target_participant_ids is null or (
      answers.participant_id = any(q.target_participant_ids)
      and interact_private.valid_group_member(answers.session_id, answers.participant_id)
    ))
));

drop policy if exists "post to assigned boards" on public.board_posts;
create policy "post to assigned boards" on public.board_posts as restrictive for insert
to anon, authenticated
with check (exists (
  select 1 from public.questions q
  where q.id = board_posts.question_id and q.session_id = board_posts.session_id
    and (q.target_participant_ids is null or (
      board_posts.participant_id = any(q.target_participant_ids)
      and interact_private.valid_group_member(board_posts.session_id, board_posts.participant_id)
    ))
));

drop policy if exists "read ungrouped board posts" on public.board_posts;
create policy "read ungrouped board posts" on public.board_posts as restrictive for select
to anon, authenticated
using (exists (
  select 1 from public.questions q
  where q.id = board_posts.question_id and q.session_id = board_posts.session_id
    and q.target_participant_ids is null
));

-- Broadcast an invalidation hint. Post contents stay behind the member check.
create or replace function interact_private.notify_group_board_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  changed jsonb;
  board_id uuid;
begin
  if TG_OP = 'DELETE' then changed := to_jsonb(OLD); else changed := to_jsonb(NEW); end if;
  if TG_TABLE_NAME = 'board_posts' then
    board_id := (changed->>'question_id')::uuid;
  else
    select question_id into board_id from public.board_posts where id = (changed->>'post_id')::uuid;
  end if;
  if exists (select 1 from public.questions where id = board_id and target_participant_ids is not null) then
    perform realtime.send('{}'::jsonb, 'refresh', 'group-board:' || board_id, false);
  end if;
  return null;
end;
$$;
revoke all on function interact_private.notify_group_board_change() from public, anon, authenticated;

drop trigger if exists group_board_refresh on public.board_posts;
create trigger group_board_refresh after insert or update or delete on public.board_posts
for each row execute function interact_private.notify_group_board_change();

drop trigger if exists group_board_refresh on public.board_reactions;
create trigger group_board_refresh after insert or delete on public.board_reactions
for each row execute function interact_private.notify_group_board_change();

create or replace function public.repeat_assignment(target_session uuid, target_question uuid, request_id uuid)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype; source public.questions%rowtype;
  quiz public.quizzes%rowtype; item public.quiz_items%rowtype;
  old_quiz uuid; old_item uuid; new_quiz uuid;
begin
  perform 1 from public.sessions where id=target_session and status='active' for update;
  if not found then raise exception '課堂已結束。'; end if;
  select * into q from public.questions where session_id=target_session and repeat_request_id=request_id;
  if found then return to_jsonb(q); end if;
  select * into source from public.questions where id=target_question and session_id=target_session;
  if not found then raise exception '找不到題目。'; end if;
  if source.type='camera_poll' then raise exception '相機作答請重新拍攝。'; end if;
  q:=source;
  q.hotspot_pins_paused:=false;
  q.id:=gen_random_uuid(); q.repeat_request_id:=request_id;
  q.repeat_root_id:=coalesce(source.repeat_root_id,source.id);
  select coalesce(max(greatest(repeat_number,answer_round)),1)+1 into q.repeat_number from public.questions
    where id=q.repeat_root_id or repeat_root_id=q.repeat_root_id;
  select title into q.title from public.questions where id=q.repeat_root_id;
  q.title:=coalesce(q.title,source.title) || '（第' || q.repeat_number || '輪）';
  q.status:='active'; q.answer_round:=1; q.created_at:=now(); q.started_at:=now(); q.stopped_at:=null;
  q.assignment_audience:=source.target_participant_ids;
  if q.board_revealed_at is not null then q.board_revealed_at:=now(); end if;
  if source.type <> 'send_screen' then
    update public.questions set status='stopped',stopped_at=now()
      where session_id=target_session and status='active' and type<>'board';
  end if;
  insert into public.questions select q.* returning * into q;
  insert into public.question_keys(question_id,session_id,correct_values)
    select q.id,target_session,correct_values from public.question_keys where question_id=source.id;
  if q.type='custom_quiz' then
    select * into quiz from public.quizzes where question_id=source.id;
    if not found or not exists(select 1 from public.quiz_items where quiz_id=quiz.id) then
      raise exception '測驗尚未出題完成，請稍後重試。';
    end if;
    old_quiz:=quiz.id; quiz.id:=gen_random_uuid(); new_quiz:=quiz.id;
    quiz.question_id:=q.id; quiz.created_at:=now();
    insert into public.quizzes select quiz.*;
    for item in select * from public.quiz_items where quiz_id=old_quiz order by position loop
      old_item:=item.id; item.id:=gen_random_uuid(); item.quiz_id:=new_quiz; item.created_at:=now();
      insert into public.quiz_items select item.*;
      insert into public.quiz_item_keys(item_id,accepted_answers,rubric)
        select item.id,accepted_answers,rubric from public.quiz_item_keys where item_id=old_item;
    end loop;
  end if;
  update public.sessions set current_question_id=case when q.type='send_screen'
      then coalesce((select id from public.questions where session_id=target_session and status='active'
        and type not in ('send_screen','board') order by created_at desc limit 1),q.id) else q.id end,
    board_question_id=case when q.type='board' then q.id else board_question_id end where id=target_session;
  return to_jsonb(q);
end; $$;
revoke all on function public.repeat_assignment(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function public.repeat_assignment(uuid,uuid,uuid) to service_role;

create or replace function public.assignment_progress(target_session uuid, target_question uuid)
returns jsonb language sql security invoker set search_path = '' as $$
  with q as (select * from public.questions where id=target_question and session_id=target_session),
  submitted as (
    select a.participant_id from public.answers a join q on q.id=a.question_id where a.round=q.answer_round
    union select a.participant_id from public.audio_responses a join q on q.id=a.question_id
    union select a.participant_id from public.file_responses a join q on q.id=a.question_id
    union select a.participant_id from public.quiz_attempts a join q on q.id=a.question_id
  )
  select jsonb_build_object('questionId',q.id,'status',q.status,'type',q.type,'round',q.repeat_number,
    'expectedIds',coalesce((select jsonb_agg(p.id) from public.participants p where p.session_id=target_session
      and p.removed_at is null and (
        (q.target_participant_ids is not null and p.id=any(q.target_participant_ids))
        or (q.target_participant_ids is null and (p.id=any(q.assignment_audience)
          or (q.assignment_audience is null and p.joined_at<=q.created_at)
          or p.joined_at between q.created_at and coalesce(q.stopped_at,now())
          or p.id in(select participant_id from submitted))))), '[]'::jsonb),
    'submittedIds',coalesce((select jsonb_agg(participant_id) from submitted
      where q.target_participant_ids is null or participant_id=any(q.target_participant_ids)),'[]'::jsonb)) from q;
$$;
revoke all on function public.assignment_progress(uuid,uuid) from public,anon,authenticated;
grant execute on function public.assignment_progress(uuid,uuid) to service_role;
create or replace function public.submit_written_answer(target_session uuid, target_question uuid, target_participant uuid, target_round integer, response_text text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype;
  a public.answers%rowtype;
  student_name text;
  session_status text;
begin
  select status into session_status from public.sessions where id = target_session for share;
  if not found then return null; end if;
  select * into q from public.questions where id = target_question and session_id = target_session
    and type = 'short_answer' and written_grading for share;
  if not found then return null; end if;
  select name into student_name from public.participants where id = target_participant
    and session_id = target_session and removed_at is null;
  if not found or (q.target_participant_ids is not null and not(target_participant = any(q.target_participant_ids))) then
    return null;
  end if;
  select * into a from public.answers where question_id = q.id and participant_id = target_participant and round = target_round;
  if found then return jsonb_build_object('answer', to_jsonb(a), 'created', false); end if;
  if q.status <> 'active' or q.answer_round <> target_round
    or session_status <> 'active'
    or now() > q.started_at + make_interval(secs => q.answer_seconds + 3)
    or response_text is null or char_length(trim(response_text)) not between 1 and 1000 then return null; end if;
  insert into public.answers(session_id, question_id, participant_id, participant_name, answer_text, round)
    values (target_session, q.id, target_participant, student_name, response_text, target_round)
    on conflict (question_id, participant_id, round) do nothing returning * into a;
  if not found then
    select * into a from public.answers where question_id = q.id and participant_id = target_participant and round = target_round;
    return jsonb_build_object('answer', to_jsonb(a), 'created', false);
  end if;
  insert into public.written_answer_grades(answer_id) values (a.id);
  return jsonb_build_object('answer', to_jsonb(a), 'created', true);
end;
$$;

notify pgrst, 'reload schema';
alter table public.sessions add column if not exists classroom_groups jsonb;
alter table public.sessions add column if not exists classroom_group_revision integer not null default 0;

create or replace function public.change_classroom_groups(
  target_session uuid, actor uuid, operation text, input jsonb
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  state jsonb;
  item jsonb;
  group_id text := input->>'id';
  label text;
  label_key text;
  icon text;
begin
  select classroom_groups into state from public.sessions
  where id=target_session and status='active' for update;
  if not found then raise exception '課程已結束。'; end if;
  state := coalesce(state, '{"groups": [], "members": {}, "chosen": {}, "round": null, "allowCustom": false}'::jsonb);

  if actor is not null then
    if operation <> 'choose' or not exists (
      select 1 from public.participants where id=actor and session_id=target_session and removed_at is null
    ) then raise exception '學員無法操作分組。'; end if;
    if state->>'round' is null or state->>'round' is distinct from input->>'round' then
      raise exception '這一輪選組已結束。';
    end if;
    if (state->'chosen') ? actor::text then return state; end if;
    if group_id is null and not (state->>'allowCustom')::boolean then raise exception '老師尚未開放自訂組名。'; end if;
  elsif operation = 'choose' then raise exception '缺少學員身分。';
  end if;

  if operation in ('add','rename') or (operation='choose' and group_id is null) then
    label := btrim(regexp_replace(normalize(coalesce(input->>'name',''), NFKC), '[[:space:]]+', ' ', 'g'));
    if char_length(label) not between 1 and 32 then raise exception '組名請輸入 1 到 32 個字。'; end if;
    label_key := lower(label);
    select value into item from jsonb_array_elements(state->'groups')
      where lower(value->>'name')=label_key and (operation<>'rename' or value->>'id'<>group_id);
    if found then
      if operation <> 'choose' then raise exception '這個組名已存在。'; end if;
      group_id := item->>'id';
    elsif operation = 'rename' then
      if not exists(select 1 from jsonb_array_elements(state->'groups') where value->>'id'=group_id) then
        raise exception '找不到此組別。';
      end if;
      state := jsonb_set(state, '{groups}', (
        select jsonb_agg(case when value->>'id'=group_id then value || jsonb_build_object('name',label,'icon',coalesce(input->>'icon', value->>'icon')) else value end order by ord)
        from jsonb_array_elements(state->'groups') with ordinality as g(value,ord)
      ));
    else
      if jsonb_array_length(state->'groups') >= 100 then raise exception '每場最多 100 組。'; end if;
      group_id := gen_random_uuid()::text;
      icon := case when actor is null then left(coalesce(nullif(input->>'icon',''),'🎨'),12) else '🌱' end;
      state := jsonb_set(state, '{groups}', (state->'groups') || jsonb_build_array(jsonb_build_object('id',group_id,'name',label,'icon',icon)));
    end if;
  end if;

  case operation
    when 'generate' then
      if jsonb_typeof(input->'groups') is distinct from 'array' then raise exception '組別資料格式不正確。'; end if;
      if jsonb_array_length(state->'groups')+jsonb_array_length(input->'groups')>100 then raise exception '每場最多 100 組。'; end if;
      for item in select value from jsonb_array_elements(input->'groups') loop
        label := btrim(regexp_replace(normalize(coalesce(item->>'name',''), NFKC), '[[:space:]]+', ' ', 'g'));
        if char_length(label) not between 1 and 32 then raise exception '組名請輸入 1 到 32 個字。'; end if;
        if exists(select 1 from jsonb_array_elements(state->'groups') where lower(value->>'name')=lower(label)) then
          raise exception '這個組名已存在。';
        end if;
        icon := left(coalesce(nullif(item->>'icon',''),'🎨'),12);
        state := jsonb_set(state, '{groups}', (state->'groups') || jsonb_build_array(
          jsonb_build_object('id',gen_random_uuid(),'name',label,'icon',icon)));
      end loop;
    when 'import' then
      if jsonb_array_length(state->'groups')>0 then return state; end if;
      if jsonb_typeof(input->'legacy') is distinct from 'object' then raise exception '舊組別資料格式不正確。'; end if;
      for item in select jsonb_build_object('name',key,'ids',value) from jsonb_each(input->'legacy') limit 100 loop
        label := btrim(regexp_replace(normalize(item->>'name', NFKC), '[[:space:]]+', ' ', 'g'));
        if char_length(label) not between 1 and 32 or jsonb_typeof(item->'ids') <> 'array' then continue; end if;
        select value->>'id' into group_id from jsonb_array_elements(state->'groups') where lower(value->>'name')=lower(label);
        if not found then
          group_id := gen_random_uuid()::text;
          state := jsonb_set(state, '{groups}', (state->'groups') || jsonb_build_array(jsonb_build_object('id',group_id,'name',label,'icon','🎨')));
        end if;
        state := jsonb_set(state, '{members}', (state->'members') || coalesce((
          select jsonb_object_agg(id::text,group_id) from public.participants
          where session_id=target_session and removed_at is null and (item->'ids') ? id::text
        ),'{}'::jsonb));
      end loop;
    when 'assign' then
      if not exists(select 1 from public.participants where id=(input->>'participantId')::uuid and session_id=target_session and removed_at is null) then raise exception '找不到此學員。'; end if;
      if group_id is null then
        state := jsonb_set(state, '{members}', (state->'members') - (input->>'participantId'));
      else
        if not exists(select 1 from jsonb_array_elements(state->'groups') where value->>'id'=group_id) then raise exception '找不到此組別。'; end if;
        state := jsonb_set(state, array['members',input->>'participantId'], to_jsonb(group_id));
      end if;
      if state->>'round' is not null then
        state := jsonb_set(state, array['chosen',input->>'participantId'], 'true'::jsonb);
      end if;
    when 'choose' then
      if not exists(select 1 from jsonb_array_elements(state->'groups') where value->>'id'=group_id) then raise exception '找不到此組別。'; end if;
      state := jsonb_set(state, array['members',actor::text], to_jsonb(group_id));
      state := jsonb_set(state, array['chosen',actor::text], 'true'::jsonb);
    when 'remove' then
      if not exists(select 1 from jsonb_array_elements(state->'groups') where value->>'id'=group_id) then
        raise exception '找不到此組別。';
      end if;
      state := jsonb_set(state, '{groups}', (select coalesce(jsonb_agg(value order by ord),'[]'::jsonb) from jsonb_array_elements(state->'groups') with ordinality as g(value,ord) where value->>'id'<>group_id));
      state := jsonb_set(state, '{members}', (select coalesce(jsonb_object_agg(key,value),'{}'::jsonb) from jsonb_each(state->'members') where value<>to_jsonb(group_id)));
    when 'open' then
      if jsonb_array_length(state->'groups')=0 and not coalesce((input->>'allowCustom')::boolean,false) then raise exception '請先新增組別。'; end if;
      state := state || jsonb_build_object('round',gen_random_uuid(),'allowCustom',coalesce((input->>'allowCustom')::boolean,false),'chosen','{}'::jsonb);
    when 'close' then state := state || '{"round":null}'::jsonb;
    when 'add' then null;
    when 'rename' then null;
    else raise exception '不支援的分組操作。';
  end case;
  update public.sessions set classroom_groups=state, classroom_group_revision=classroom_group_revision+1 where id=target_session;
  return state;
end;
$$;
revoke all on function public.change_classroom_groups(uuid,uuid,text,jsonb) from public, anon, authenticated;
grant execute on function public.change_classroom_groups(uuid,uuid,text,jsonb) to service_role;
notify pgrst, 'reload schema';

-- Live drafts belong to the student who made them and the teacher. The public
-- Realtime topic carries only a refresh hint, never names or coordinates.
alter table public.questions add column if not exists hotspot_live boolean not null default false;

create table if not exists public.hotspot_pins (
  question_id uuid not null references public.questions(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  positions text[] not null,
  primary key (question_id, participant_id)
);
create index if not exists hotspot_pins_participant_idx on public.hotspot_pins (participant_id);

create table if not exists public.hotspot_scorecards (
  question_id uuid primary key references public.questions(id) on delete cascade,
  areas jsonb not null
);
alter table public.hotspot_pins enable row level security;
alter table public.hotspot_scorecards enable row level security;
revoke all on public.hotspot_pins, public.hotspot_scorecards from public, anon, authenticated;
grant select, insert, update, delete on public.hotspot_pins, public.hotspot_scorecards to service_role;

alter table public.answers add column if not exists hotspot_score integer
  check (hotspot_score between 0 and 20 and mod(hotspot_score, 2) = 0);

drop policy if exists "live hotspots use verified pin updates" on public.answers;
create policy "live hotspots use verified pin updates" on public.answers as restrictive for insert
to anon, authenticated with check (
  hotspot_score is null
  and not exists (select 1 from public.questions q where q.id = question_id and q.hotspot_live)
);

create or replace function public.save_hotspot_pins(target_session uuid, target_question uuid, actor uuid, pins text[])
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype;
begin
  perform 1 from public.sessions where id = target_session and status = 'active'
    and current_question_id = target_question for share;
  if not found then return false; end if;

  -- Writers can share this lock with each other. Stopping the question waits
  -- for accepted edits, then archives that exact snapshot in the same transaction.
  select * into q from public.questions where id = target_question and session_id = target_session for share;
  if not found or not q.hotspot_live or q.status <> 'active' or q.hotspot_pins_paused
    or (q.target_participant_ids is not null and not (actor = any(q.target_participant_ids)))
    or (q.answer_seconds is not null and q.started_at is not null
        and clock_timestamp() > q.started_at + make_interval(secs => q.answer_seconds + 3))
    or not exists (select 1 from public.participants where id = actor and session_id = target_session and removed_at is null)
    or pins is null or cardinality(pins) > coalesce(q.max_pins, 1)
    or exists (select 1 from unnest(pins) p where p is null or length(p) <> 13 or p !~ '^(0[.][0-9]{4}|1[.]0000),(0[.][0-9]{4}|1[.]0000)')
  then return false; end if;

  insert into public.hotspot_pins (question_id, participant_id, positions)
  values (target_question, actor, pins)
  on conflict (question_id, participant_id) do update set positions = excluded.positions
  where public.hotspot_pins.positions is distinct from excluded.positions;

  if found then perform realtime.send('{}'::jsonb, 'refresh', 'hotspot:' || target_question, false); end if;
  return true;
end;
$$;
revoke all on function public.save_hotspot_pins(uuid, uuid, uuid, text[]) from public, anon, authenticated;
grant execute on function public.save_hotspot_pins(uuid, uuid, uuid, text[]) to service_role;

create or replace function interact_private.freeze_hotspot_pins()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if new.answer_round <> old.answer_round or (old.status = 'stopped' and new.status = 'active') then
    raise exception '已鎖定的圖上點選無法重新開放。';
  end if;

  if old.status = 'active' and new.status = 'stopped' then
    insert into public.answers (session_id, question_id, participant_id, participant_name, answer_values, round)
    select new.session_id, new.id, p.id, p.name, pins.positions, new.answer_round
      from public.hotspot_pins pins
      join public.participants p on p.id = pins.participant_id
      where pins.question_id = new.id and p.removed_at is null and cardinality(pins.positions) > 0
    on conflict (question_id, participant_id, round) do nothing;
    perform realtime.send('{}'::jsonb, 'refresh', 'hotspot:' || new.id, false);
  end if;
  return new;
end;
$$;
revoke all on function interact_private.freeze_hotspot_pins() from public, anon, authenticated;
drop trigger if exists freeze_hotspot_pins on public.questions;
create trigger freeze_hotspot_pins after update of status, answer_round on public.questions
for each row when (old.hotspot_live and (old.status is distinct from new.status or old.answer_round is distinct from new.answer_round))
execute function interact_private.freeze_hotspot_pins();

create or replace function public.confirm_hotspot_score(target_session uuid, target_question uuid, areas jsonb, scores jsonb)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  max_pins integer;
  locked_round integer;
begin
  select coalesce(q.max_pins, 1), q.answer_round into max_pins, locked_round from public.questions q
  where q.id = target_question and q.session_id = target_session and q.hotspot_live and q.status = 'stopped'
  for update;
  if not found or jsonb_typeof(areas) is distinct from 'array' then return false; end if;
  if jsonb_array_length(areas) not between 1 and max_pins then return false; end if;

  -- Commit the scorecard and answer grades together. A retried confirmation
  -- keeps the original grades.
  insert into public.hotspot_scorecards (question_id, areas) values (target_question, areas)
  on conflict (question_id) do nothing;
  if not found then return false; end if;

  with scored_answers as (
    select a.id,
      2 * least(greatest(coalesce(score.hits, 0), 0), cardinality(a.answer_values), jsonb_array_length(areas)) as points
    from public.answers a
    left join jsonb_to_recordset(scores) as score(participant_id uuid, hits integer)
      on score.participant_id = a.participant_id
    where a.question_id = target_question and a.round = locked_round
  )
  update public.answers a
  set hotspot_score = scored_answers.points
  from scored_answers where a.id = scored_answers.id;
  perform realtime.send('{}'::jsonb, 'refresh', 'hotspot:' || target_question, false);
  return true;
end;
$$;
revoke all on function public.confirm_hotspot_score(uuid, uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.confirm_hotspot_score(uuid, uuid, jsonb, jsonb) to service_role;

notify pgrst, 'reload schema';


alter table public.questions add column if not exists audio_ai_grading boolean not null default true;
alter table public.hotspot_pins add column if not exists pin_times jsonb not null default '{}';
alter table public.hotspot_scorecards add column if not exists scored_at timestamptz;
alter table public.hotspot_scorecards add column if not exists stage_ids uuid[] not null default '{}';

create or replace function interact_private.stamp_hotspot_pins()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare
  saved_times jsonb := '{}';
begin
  if tg_op = 'UPDATE' then saved_times := old.pin_times; end if;
  select coalesce(jsonb_object_agg(pin, coalesce(saved_times -> pin, to_jsonb(clock_timestamp()))), '{}')
    into new.pin_times
    from unnest(new.positions) pin;
  return new;
end;
$$;

revoke all on function interact_private.stamp_hotspot_pins() from public, anon, authenticated;
drop trigger if exists stamp_hotspot_pins on public.hotspot_pins;
create trigger stamp_hotspot_pins before insert or update of positions on public.hotspot_pins
for each row execute function interact_private.stamp_hotspot_pins();

create or replace function interact_private.freeze_hotspot_pins()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if new.answer_round <> old.answer_round or (old.status = 'stopped' and new.status = 'active') then
    raise exception '已鎖定的圖上點選無法重新開放。';
  end if;
  if old.status = 'active' and new.status = 'stopped' then
    insert into public.answers (session_id, question_id, participant_id, participant_name, answer_values, round)
    select new.session_id, new.id, p.id, p.name, pins.positions, new.answer_round
    from public.hotspot_pins pins join public.participants p on p.id = pins.participant_id
    where pins.question_id = new.id and p.removed_at is null
      and (cardinality(pins.positions) > 0 or exists (
        select 1 from public.answers a where a.question_id = new.id and a.participant_id = p.id and a.round = new.answer_round
      ))
    on conflict (question_id, participant_id, round) do update set answer_values = excluded.answer_values;
    perform realtime.send('{}'::jsonb, 'refresh', 'hotspot:' || new.id, false);
  end if;
  return new;
end;
$$;

create or replace function public.award_hotspot_stage(target_session uuid, target_question uuid, stage_id uuid, area jsonb)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype;
  card public.hotspot_scorecards%rowtype;
  left_edge numeric := (area->>'left')::numeric;
  right_edge numeric := (area->>'right')::numeric;
  top_edge numeric := (area->>'top')::numeric;
  bottom_edge numeric := (area->>'bottom')::numeric;
  stage_time timestamptz;
begin
  -- Pin saves take a shared lock on this row, so the stage uses exactly the
  -- pins accepted up to the instant this exclusive lock is acquired.
  select * into q from public.questions where id = target_question and session_id = target_session
    and hotspot_live and status in ('active','stopped') for update;
  if not found or stage_id is null or left_edge is null or right_edge is null or top_edge is null or bottom_edge is null
    or left_edge < 0 or top_edge < 0 or right_edge > 1 or bottom_edge > 1 or left_edge >= right_edge or top_edge >= bottom_edge then
    return false;
  end if;
  select * into card from public.hotspot_scorecards where question_id = target_question;
  if stage_id = any(card.stage_ids) then return true; end if;
  if card.question_id is not null and (card.scored_at is null or jsonb_array_length(card.areas) >= 10) then
    return false;
  end if;
  stage_time := clock_timestamp();
  insert into public.hotspot_scorecards (question_id, areas, scored_at, stage_ids)
    values (target_question, jsonb_build_array(area), stage_time, array[stage_id])
  on conflict (question_id) do update set areas = hotspot_scorecards.areas || excluded.areas,
    scored_at = excluded.scored_at, stage_ids = hotspot_scorecards.stage_ids || excluded.stage_ids;

  insert into public.answers (session_id, question_id, participant_id, participant_name, round, hotspot_score)
  select target_session, target_question, p.id, p.name, q.answer_round, 2
  from public.hotspot_pins draft join public.participants p on p.id = draft.participant_id
  where draft.question_id = target_question and p.removed_at is null and exists (
    select 1 from unnest(draft.positions) pin
    where (card.scored_at is null or (draft.pin_times ->> pin)::timestamptz > card.scored_at)
      and split_part(pin, ',', 1)::numeric between left_edge and right_edge
      and split_part(pin, ',', 2)::numeric between top_edge and bottom_edge
  )
  on conflict (question_id, participant_id, round) do update
    set hotspot_score = least(20, coalesce(answers.hotspot_score, 0) + excluded.hotspot_score);
  perform realtime.send('{}'::jsonb, 'refresh', 'hotspot:' || target_question, false);
  return true;
end;
$$;

revoke all on function public.award_hotspot_stage(uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.award_hotspot_stage(uuid, uuid, uuid, jsonb) to service_role;
notify pgrst, 'reload schema';

alter table public.participant_points add column if not exists group_award_id uuid;
alter table public.participant_points drop constraint if exists participant_points_points_check;
alter table public.participant_points add constraint participant_points_points_check
  check (points > 0 and (group_award_id is not null or points <= 10));

create table if not exists public.group_award_batches (
  session_id uuid not null references public.sessions(id) on delete cascade,
  request_id uuid not null,
  primary key (session_id, request_id)
);
alter table public.group_award_batches enable row level security;
revoke all on public.group_award_batches from public, anon, authenticated;
grant select, insert, update, delete on public.group_award_batches to service_role;

create or replace function public.award_classroom_groups(target_session uuid, batch_id uuid, awards jsonb)
returns integer language plpgsql set search_path = '' as $$
declare
  state jsonb;
  affected integer;
begin
  select classroom_groups into state from public.sessions where id = target_session for share;
  insert into public.group_award_batches values (target_session, batch_id) on conflict do nothing;
  if not found then return 0; end if;
  if jsonb_typeof(awards) is distinct from 'object' or awards = '{}'::jsonb then
    raise exception '請填寫至少一組的加分。';
  end if;
  if exists (
    select 1 from jsonb_each(awards) a
    where jsonb_typeof(a.value) <> 'number' or a.value::text !~ '^[1-9][0-9]{0,9}$'
      or (a.value::text)::numeric > 2147483647
      or not exists (select 1 from jsonb_array_elements(coalesce(state -> 'groups','[]'::jsonb)) g where g ->> 'id' = a.key)
  ) then
    raise exception '加分須為正整數，且組別須在目前名單中。';
  end if;
  insert into public.participant_points(session_id, participant_id, points, group_award_id)
  select target_session, p.id, a.value::integer, batch_id
  from public.participants p
  join jsonb_each_text(awards) a on a.key = state -> 'members' ->> p.id::text
  where p.session_id = target_session and p.removed_at is null;
  get diagnostics affected = row_count;
  return affected;
end;
$$;
revoke all on function public.award_classroom_groups(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.award_classroom_groups(uuid, uuid, jsonb) to service_role;

alter table public.participants add column if not exists device_count integer not null default 1;
alter table public.participants add column if not exists identity_separated boolean not null default false;
create index if not exists participants_session_display_name_idx on public.participants (session_id, lower(btrim(name)));

create table if not exists public.participant_devices (
  session_id uuid not null references public.sessions(id) on delete cascade,
  device_id text not null,
  participant_id uuid not null references public.participants(id) on delete cascade,
  token_hash text not null,
  primary key (session_id, device_id)
);
create index if not exists participant_devices_participant_idx on public.participant_devices (participant_id);
create unique index if not exists participant_devices_token_idx on public.participant_devices (session_id, token_hash);
alter table public.participant_devices enable row level security;
revoke all on public.participant_devices from public, anon, authenticated;
grant select, insert, update, delete on public.participant_devices to service_role;

create or replace function public.join_classroom_device(target_session uuid, display_name text, device text, credential text)
returns jsonb language plpgsql set search_path = '' as $$
declare
  current_participant public.participants%rowtype;
  blocked boolean;
begin
  perform 1 from public.sessions where id = target_session and status = 'active' for update;
  if not found then raise exception '這個場次目前無法加入。'; end if;

  select p.* into current_participant from public.participant_devices d
    join public.participants p on p.id = d.participant_id
    where d.session_id = target_session and d.device_id = device;
  if not found then
    select p.* into current_participant from public.participants p
      where p.session_id = target_session and p.device_id = device;
  end if;

  if current_participant.removed_at is not null then
    delete from public.participant_devices where session_id = target_session and device_id = device;
    update public.participants set device_id = 'removed:' || id::text
      where session_id = target_session and device_id = device and removed_at is not null;
    current_participant := null;
  end if;

  if current_participant.id is null then
    select exists (
      select 1 from public.participants p where p.session_id = target_session
      and lower(btrim(p.name)) = lower(btrim(display_name)) and p.identity_separated and p.removed_at is null
    ) into blocked;
    if not blocked then
      select p.* into current_participant from public.participants p
        where p.session_id = target_session and p.removed_at is null
          and lower(btrim(p.name)) = lower(btrim(display_name))
        order by p.joined_at, p.id limit 1;
    end if;
    if current_participant.id is null then
      insert into public.participants(session_id, name, device_id, identity_separated)
        values (target_session, display_name, device, blocked) returning * into current_participant;
    end if;
  end if;

  insert into public.participant_devices(session_id, device_id, participant_id, token_hash)
  values (target_session, device, current_participant.id, credential)
  on conflict (session_id, device_id) do update set token_hash = excluded.token_hash,
    participant_id = excluded.participant_id;
  if current_participant.device_id = device then
    delete from public.participant_session_keys where participant_id = current_participant.id;
  end if;
  update public.participants p set device_count = (
    select count(*) from public.participant_devices d where d.participant_id = p.id and d.device_id <> p.device_id
  ) + 1, last_seen_at = now() where p.id = current_participant.id returning * into current_participant;
  return to_jsonb(current_participant);
end;
$$;

create or replace function public.split_classroom_devices(target_session uuid, actor uuid)
returns integer language plpgsql set search_path = '' as $$
declare
  state jsonb;
  original public.participants%rowtype;
  device record;
  new_participant uuid;
  group_id text;
  moved integer := 0;
begin
  select classroom_groups into state from public.sessions where id = target_session for update;
  select * into original from public.participants where id = actor and session_id = target_session and removed_at is null for update;
  if not found or original.device_count < 2 then return 0; end if;

  group_id := state -> 'members' ->> actor::text;
  for device in select device_id from public.participant_devices
    where participant_id = actor and session_id = target_session and device_id <> original.device_id
  loop
    insert into public.participants(session_id, name, device_id, identity_separated)
      values (target_session, original.name, device.device_id, true)
      returning id into new_participant;
    update public.participant_devices d set participant_id = new_participant
      where d.session_id = target_session and d.device_id = device.device_id;
    if group_id is not null then
      state := jsonb_set(state, array['members', new_participant::text], to_jsonb(group_id), true);
    end if;
    update public.questions set target_participant_ids = array_append(target_participant_ids, new_participant)
      where session_id = target_session and status = 'active' and actor = any(target_participant_ids);
    moved := moved + 1;
  end loop;
  update public.sessions set classroom_groups = state, classroom_group_revision = classroom_group_revision + 1
    where id = target_session and group_id is not null;
  update public.participants set device_count = 1, identity_separated = true where id = actor;
  return moved;
end;
$$;
revoke all on function public.join_classroom_device(uuid,text,text,text), public.split_classroom_devices(uuid,uuid)
  from public, anon, authenticated;
grant execute on function public.join_classroom_device(uuid,text,text,text), public.split_classroom_devices(uuid,uuid)
  to service_role;

create or replace function interact_private.valid_group_member(target_session uuid, target_participant uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  with credential as (
    select encode(sha256(convert_to(nullif(current_setting('request.headers', true), '')::jsonb
      ->> 'x-interact-participant-token', 'UTF8')), 'hex') as hash
  )
  select exists (
    select 1 from public.participants p cross join credential c
    where p.id = target_participant and p.session_id = target_session and p.removed_at is null
      and (
        exists (select 1 from public.participant_session_keys k where k.participant_id = p.id and k.token_hash = c.hash)
        or exists (select 1 from public.participant_devices d where d.participant_id = p.id and d.session_id = target_session and d.token_hash = c.hash)
      )
  );
$$;

drop policy if exists "verify shared answer identity" on public.answers;
create policy "verify shared answer identity" on public.answers as restrictive for insert to anon, authenticated
with check (not exists (select 1 from public.participants p where p.id = answers.participant_id
  and (p.device_count > 1 or p.identity_separated))
  or interact_private.valid_group_member(answers.session_id, answers.participant_id));

drop policy if exists "verify shared message identity" on public.messages;
create policy "verify shared message identity" on public.messages as restrictive for insert to anon, authenticated
with check (not exists (select 1 from public.participants p where p.id = messages.participant_id
  and (p.device_count > 1 or p.identity_separated))
  or interact_private.valid_group_member(messages.session_id, messages.participant_id));

notify pgrst, 'reload schema';

alter table public.shared_files add column if not exists downloadable boolean not null default false;
alter table public.shared_files add column if not exists storage_bucket text not null default 'interact-files';
insert into storage.buckets (id, name, public) values ('interact-teacher-files', 'interact-teacher-files', false)
on conflict (id) do update set public = false;
drop policy if exists "public read shared files" on public.shared_files;
create policy "public read shared files" on public.shared_files for select to anon, authenticated using (downloadable);

alter table public.quizzes add column if not exists graded boolean not null default true;
alter table public.quizzes drop constraint if exists quizzes_total_points_check;
alter table public.quizzes alter column total_points type numeric(10,2);
alter table public.quizzes add constraint quizzes_total_points_check check (total_points >= 0 and (graded = (total_points > 0)));
alter table public.quiz_items add column if not exists allow_multiple boolean not null default false;
alter table public.quiz_items drop constraint if exists quiz_items_position_check;
alter table public.quiz_items add constraint quiz_items_position_check check (position between 1 and 100);
alter table public.quiz_items drop constraint if exists quiz_items_prompt_text_check;
alter table public.quiz_items add constraint quiz_items_prompt_text_check check (char_length(prompt_text) between 1 and 12000);
alter table public.quiz_items drop constraint if exists quiz_items_points_check;
alter table public.quiz_items alter column points type numeric(10,2);
alter table public.quiz_items add constraint quiz_items_points_check check (points >= 0);
alter table public.quiz_attempts drop constraint if exists quiz_attempts_max_score_check;
alter table public.quiz_attempts drop constraint if exists quiz_attempts_total_score_check;
alter table public.quiz_attempts alter column max_score type numeric(10,2), alter column total_score type numeric(10,2);
alter table public.quiz_attempts add constraint quiz_attempts_max_score_check check (max_score >= 0);
alter table public.quiz_attempts add constraint quiz_attempts_total_score_check check (total_score between 0 and max_score);
alter table public.quiz_item_answers alter column score type numeric(10,2);

notify pgrst, 'reload schema';

alter table public.quizzes add column if not exists survey_description text;
alter table public.quiz_items add column if not exists survey_details jsonb;
create or replace function public.submit_classroom_survey(
  target_session uuid, target_question uuid, target_quiz uuid, actor uuid,
  participant_display_name text, attempt_id uuid, responses jsonb
) returns jsonb language plpgsql set search_path = '' as $$
declare
  activity public.questions%rowtype;
  attempt public.quiz_attempts%rowtype;
begin
  perform 1 from public.sessions where id = target_session and status = 'active' for share;
  if not found then raise exception '問卷已停止填答。'; end if;
  select * into activity from public.questions
    where id = target_question and session_id = target_session and status = 'active' for share;
  if not found then raise exception '問卷已停止填答。'; end if;
  if activity.answer_seconds is not null and activity.started_at is not null
    and clock_timestamp() > activity.started_at + make_interval(secs => activity.answer_seconds + 3) then
    raise exception '填答時間已結束。';
  end if;
  if not exists (select 1 from public.quizzes where id = target_quiz and question_id = target_question and not graded) then
    raise exception '找不到可填答的問卷。';
  end if;
  insert into public.quiz_attempts(id, session_id, question_id, quiz_id, participant_id, participant_name, status, max_score)
    values (attempt_id, target_session, target_question, target_quiz, actor, participant_display_name, 'graded', 0)
    returning * into attempt;
  insert into public.quiz_item_answers(attempt_id, item_id, answer_text, answer_values)
    select attempt_id, r.item_id, r.answer_text, r.answer_values
    from jsonb_to_recordset(responses) as r(item_id uuid, answer_text text, answer_values text[]);
  insert into public.answers(session_id, question_id, participant_id, participant_name, answer_text, round)
    values (target_session, target_question, actor, participant_display_name, '[問卷已送出]', activity.answer_round);
  return to_jsonb(attempt);
end;
$$;
revoke all on function public.submit_classroom_survey(uuid,uuid,uuid,uuid,text,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.submit_classroom_survey(uuid,uuid,uuid,uuid,text,uuid,jsonb) to service_role;
notify pgrst, 'reload schema';

alter table public.quizzes add column if not exists original_exam jsonb;
alter table public.quiz_item_answers add column if not exists image_path text;
alter table public.quiz_items drop constraint if exists quiz_items_type_check;
alter table public.quiz_items add constraint quiz_items_type_check
  check (type in ('multiple_choice', 'fill_blank', 'short_answer', 'ordering', 'matching'));
alter table public.questions drop constraint if exists questions_answer_seconds_check;
alter table public.questions add constraint questions_answer_seconds_check
  check (answer_seconds is null or answer_seconds between 5 and (case when type='custom_quiz' then 10800 else 600 end));

insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
values ('interact-exam-answers', 'interact-exam-answers', false, 5242880, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public=false, file_size_limit=excluded.file_size_limit, allowed_mime_types=excluded.allowed_mime_types;

create or replace function public.publish_original_exam(target_session uuid, draft_id uuid, draft_title text, audience uuid[], answer_time integer, exam jsonb, items jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype;
  exam_id uuid := gen_random_uuid();
  item jsonb;
  item_id uuid;
  item_position integer := 0;
begin
  perform 1 from public.sessions where id=target_session and status='active' for update;
  if not found then raise exception '場次已停止。'; end if;
  select * into q from public.questions where id=draft_id and session_id=target_session and type='custom_quiz';
  if found then return to_jsonb(q); end if;
  update public.questions set status='stopped', stopped_at=now()
    where session_id=target_session and status='active' and type<>'board';
  insert into public.questions(id,session_id,type,status,title,target_participant_ids,assignment_audience,answer_seconds)
    values (draft_id,target_session,'custom_quiz','active',draft_title,audience,audience,answer_time)
    returning * into q;
  insert into public.quizzes(id,session_id,question_id,title,direction,requested_type,total_points,graded,original_exam)
    values (exam_id,target_session,q.id,draft_title,'','random',
      (select sum((entry->>'points')::numeric) from jsonb_array_elements(items) entry),true,exam);
  for item in select value from jsonb_array_elements(items) loop
    item_position := item_position + 1;
    insert into public.quiz_items(quiz_id, position, type, prompt_text, options, points, allow_multiple)
      values (exam_id,item_position,item->>'type',item->>'prompt_text',item->'options',(item->>'points')::numeric,
        coalesce((item->>'allow_multiple')::boolean,false))
      returning id into item_id;
    insert into public.quiz_item_keys(item_id,accepted_answers,rubric)
      values (item_id,array(select jsonb_array_elements_text(item->'accepted_answers')),item->>'rubric');
  end loop;
  update public.sessions set current_question_id=q.id where id=target_session;
  return to_jsonb(q);
end;
$$;

create or replace function public.submit_original_exam(target_session uuid, target_question uuid, target_quiz uuid,
  actor uuid, actor_name text, attempt_id uuid, responses jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  q public.questions%rowtype;
  quiz public.quizzes%rowtype;
  attempt public.quiz_attempts%rowtype;
begin
  perform 1 from public.sessions where id=target_session and status='active' for share;
  if not found then raise exception '測驗已停止作答。'; end if;
  select * into q from public.questions where id=target_question and session_id=target_session and status='active' for share;
  if not found or (q.target_participant_ids is not null and not (actor=any(q.target_participant_ids))) then
    raise exception '測驗已停止或未派送給你。';
  end if;
  if q.answer_seconds is not null and clock_timestamp() > q.started_at + make_interval(secs => q.answer_seconds + 3) then
    raise exception '作答時間已結束。';
  end if;
  select * into quiz from public.quizzes where id=target_quiz and question_id=q.id and original_exam is not null;
  if not found then raise exception '找不到原卷。'; end if;
  insert into public.quiz_attempts(id,session_id,question_id,quiz_id,participant_id,participant_name,max_score,status)
    values (attempt_id,target_session,q.id,quiz.id,actor,actor_name,quiz.total_points,
      case when quiz.original_exam->>'collectOnly'='true' then 'graded' else 'grading' end)
    returning * into attempt;
  insert into public.quiz_item_answers(attempt_id,item_id,answer_text,answer_values,image_path)
    select attempt.id,r.item_id,r.answer_text,r.answer_values,r.image_path
    from jsonb_to_recordset(responses) as r(item_id uuid,answer_text text,answer_values text[],image_path text)
    join public.quiz_items i on i.id=r.item_id and i.quiz_id=quiz.id;
  insert into public.answers(session_id,question_id,participant_id,participant_name,answer_text,round)
    values (target_session,q.id,actor,actor_name,case when attempt.status='graded' then '[原卷已交卷]' else '[自訂測驗評分中]' end,q.answer_round);
  return to_jsonb(attempt);
end;
$$;

revoke all on function public.publish_original_exam(uuid,uuid,text,uuid[],integer,jsonb,jsonb),
  public.submit_original_exam(uuid,uuid,uuid,uuid,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.publish_original_exam(uuid,uuid,text,uuid[],integer,jsonb,jsonb),
  public.submit_original_exam(uuid,uuid,uuid,uuid,text,uuid,jsonb) to service_role;
notify pgrst, 'reload schema';
