-- OpenAI GPT-6.1 Terra and GPT-6 Luna, verified against the official model
-- pages and registered for Responses API function calling.
--
-- Both models support reasoning.effort none/low/medium/high/xhigh/max. Keep
-- minimal accepted for legacy model versions already stored by this CRM.
alter table public.ai_agent_versions
  drop constraint if exists ai_agent_versions_reasoning_effort_check;
alter table public.ai_agent_versions
  add constraint ai_agent_versions_reasoning_effort_check
  check (reasoning_effort is null or reasoning_effort in ('none','minimal','low','medium','high','xhigh','max'));

insert into public.ai_models
  (provider, model_id, display_name, description, context_window,
   input_price_per_million_cents, output_price_per_million_cents,
   supports_tools, is_default_for_provider, supports_vision, source, metadata)
values
  ('openai', 'gpt-6.1-terra', 'GPT-6.1 Terra',
   'OpenAI GPT-6.1 Terra. Function calling uses the Responses API.',
   1050000, 100, 500, true, false, true, 'manual',
   jsonb_build_object(
     'api_endpoint', 'responses',
     'function_calling_endpoint', 'responses',
     'reasoning_effort', jsonb_build_array('none','low','medium','high','xhigh','max'),
     'prompt_caching', jsonb_build_object('supported', true, 'cached_input_price_cents_per_million', 5, 'cache_write_30m_price_cents_per_million', 125),
     'verification_source', 'https://developers.openai.com/api/docs/models/gpt-6.1-terra'
   )),
  ('openai', 'gpt-6-luna', 'GPT-6 Luna',
   'OpenAI GPT-6 Luna. Function calling uses the Responses API.',
   1050000, 10, 50, true, false, true, 'manual',
   jsonb_build_object(
     'api_endpoint', 'responses',
     'function_calling_endpoint', 'responses',
     'reasoning_effort', jsonb_build_array('none','low','medium','high','xhigh','max'),
     'prompt_caching', jsonb_build_object('supported', true, 'cached_input_price_cents_per_million', 1, 'cache_write_30m_price_cents_per_million', 12.5),
     'verification_source', 'https://developers.openai.com/api/docs/models/gpt-6-luna'
   ))
on conflict (provider, model_id) do update set
  display_name = excluded.display_name,
  description = excluded.description,
  context_window = excluded.context_window,
  input_price_per_million_cents = excluded.input_price_per_million_cents,
  output_price_per_million_cents = excluded.output_price_per_million_cents,
  supports_tools = excluded.supports_tools,
  supports_vision = excluded.supports_vision,
  metadata = public.ai_models.metadata || excluded.metadata;

insert into public.ai_pricing
  (model, prompt_cents_per_million_tokens, completion_cents_per_million_tokens, notes)
values
  ('gpt-6.1-terra', 100, 500, 'OpenAI official model page; Responses API; migration 0187'),
  ('gpt-6-luna', 10, 50, 'OpenAI official model page; Responses API; migration 0187')
on conflict (model) do update set
  prompt_cents_per_million_tokens = excluded.prompt_cents_per_million_tokens,
  completion_cents_per_million_tokens = excluded.completion_cents_per_million_tokens,
  notes = excluded.notes,
  superseded_at = null;

