# OmniStudio AI — Shared Internal API & Contract Reference

Base API URL: `/api/v1` (backend `http://127.0.0.1:8000/api/v1`). Auth: `Authorization: Bearer <access_token>`.
All timestamps are ISO-8601 UTC strings. All IDs are UUIDv4 strings.

## Auth (`/api/v1/auth`)
- `POST /register` `{email, password, name}` -> `{access_token, refresh_token, user}` (first user becomes `admin`)
- `POST /login` `{email, password}` -> `{access_token, refresh_token, user}`
- `POST /refresh` `{refresh_token}` -> `{access_token, refresh_token}`
- `POST /logout` `{refresh_token?}` -> `{ok: true}`
- `GET /me` -> `UserOut` (includes `about_user`, `response_style`, `memory_enabled`, `preferences`, `role`)
- `PATCH /me` `{name?, about_user?, response_style?, memory_enabled?, preferences?}` -> `UserOut`
- `GET /status` -> `{has_users, allow_open_registration, db_capabilities, freellmapi_url, agy_byom_enabled}`
- `GET /users` (admin) -> `UserOut[]`

## Models & Providers (`/api/v1/models`)
- `GET /models` -> `{models: ModelInfo[], providers: ProviderSummary[], synced_at}`
  `ModelInfo`: `{id, label, provider_id, provider_name, provider_kind, available, supports_vision, supports_tools, supports_reasoning, is_fast, context_window, owned_by, source: "freellmapi"|"agy-byom"|"custom"}`
- `POST /models/sync` -> refreshes FreeLLMAPI `/v1/models` + `agy-byom` `/v1beta/models` + custom providers
- `GET /providers` -> `ProviderOut[]` (never exposes decrypted api_key!)
- `POST /providers` `{name, kind, base_url, api_key?, is_enabled?}` -> `ProviderOut`
- `PATCH /providers/{id}` / `DELETE /providers/{id}`

## Conversations & Branching (`/api/v1/conversations`)
- `GET /conversations?q=&project_id=&archived=false&pinned=` -> `ConversationOut[]`
- `POST /conversations` `{title?, project_id?, assistant_id?, model_id?, mode?, thinking_effort?, is_temporary?}` -> `ConversationOut`
- `GET /conversations/{id}` -> `{conversation, messages, active_path_ids, branches}`
  `branches`: `Record<parent_id_or_root, string[]>` (ordered sibling message IDs so UI renders `< 1/2 >`!)
- `PATCH /conversations/{id}` `{title?, project_id?, model_id?, thinking_effort?, is_pinned?, is_archived?, active_leaf_id?}` -> `ConversationOut`
- `DELETE /conversations/{id}` -> `{ok: true}`
- `POST /conversations/{id}/messages/{msg_id}/feedback` `{feedback: 1|-1|null, note?}`
- `POST /conversations/{id}/export?format=json|html|markdown` -> file download
- `GET /conversations/export-all?format=json|html` -> bulk download
- `DELETE /conversations/wipe-all` `{confirm: true}` -> wipes user's conversations

## Chat Streaming (`/api/v1/chat`)
- `POST /chat/stream` (SSE `text/event-stream`)
  Body: `{conversation_id, content, parent_id?, model_id?, mode?, thinking_effort?, quoted_text?, attachment_ids?, web_search?, use_rag?, use_mcp?, use_memory?, regenerate_from_message_id?, instruction_override?, stream_id?}`
  SSE events:
  - `meta`: `{stream_id, user_message, assistant_message_id, model_id, context_tokens_used, context_window_limit}`
  - `thought`: `{delta}` (streaming `<think>` reasoning trace)
  - `token`: `{delta}`
  - `citation`: `{id, title, url?, file_id?, filename?, page_number?, snippet}`
  - `tool_call`: `{id, name, status, args?, result_preview?}`
  - `artifact`: `{artifact}` (auto-detected Canvas artifact block created/updated)
  - `follow_ups`: `{suggestions: string[]}`
  - `done`: `{message, conversation, context_tokens_used, context_window_limit}`
  - `error`: `{message}`
- `POST /chat/stop/{stream_id}` -> `{ok: true}`
- `POST /chat/enhance-prompt` `{prompt, model_id?}` -> `{enhanced_prompt, chips: string[]}`
- `POST /chat/compact/{conversation_id}` -> `{summary, context_tokens_used}`

## Projects (`/api/v1/projects`), Assistants (`/api/v1/assistants`), Shares (`/api/v1/shares`), Artifacts (`/api/v1/artifacts`), Memory (`/api/v1/memory`), Approvals (`/api/v1/approvals`), Jobs (`/api/v1/jobs`)
- Projects: `GET/POST /projects`, `GET/PATCH/DELETE /projects/{id}`, `GET /projects/{id}/files`
- Assistants: `GET/POST /assistants`, `GET/PATCH/DELETE /assistants/{id}`, `POST /assistants/{id}/share`
- Shares: `POST /shares` `{resource_type, resource_id, title?, visibility?}`, `GET /shares`, `DELETE /shares/{id}`, `GET /shares/public/{token}` (NO auth!)
- Artifacts: `GET/POST /artifacts`, `GET/PATCH/DELETE /artifacts/{id}`, `GET /artifacts/{id}/versions`, `POST /artifacts/{id}/restore/{version}`, `POST /artifacts/{id}/inline-edit` `{selected_text, instruction, model_id?}`, `GET /artifacts/{id}/export?format=pdf|docx|xlsx|pptx|csv|md|html`
- Memory: `GET/POST /memory`, `PATCH/DELETE /memory/{id}`, `POST /memory/extract/{conversation_id}`
- Approvals: `GET /approvals?status=pending`, `POST /approvals/{id}/decision` `{status: "approved"|"rejected", note?}`
- Jobs: `GET /jobs`, `GET /jobs/{id}`, `POST /jobs/{id}/cancel`, `GET /jobs/stream` (SSE notifications)

## Swarm (`/api/v1/swarm`), Research (`/api/v1/research`), Scheduler (`/api/v1/scheduler`)
- `POST /swarm/runs` `{task, conversation_id?, model_id?, roles?, max_rounds?, background?}` -> `{run}` (plus SSE `GET /swarm/runs/{id}/stream`)
- `GET /swarm/runs`, `GET /swarm/runs/{id}`, `POST /swarm/runs/{id}/cancel`
- `POST /research/runs` `{query, depth?, model_id?, conversation_id?, background?}` -> `{run}` (plus SSE `GET /research/runs/{id}/stream`)
- `GET /research/runs`, `GET /research/runs/{id}`, `POST /research/runs/{id}/cancel`
- `GET/POST /scheduler/tasks`, `PATCH/DELETE /scheduler/tasks/{id}`, `POST /scheduler/tasks/{id}/run`

## Files (`/api/v1/files`), Media (`/api/v1/media`), Voice (`/api/v1/voice`)
- Files: `POST /files/upload` (multipart: `file`, `project_id?`, `conversation_id?`), `GET /files`, `GET /files/{id}`, `GET /files/{id}/raw` (supports Range / inline PDF rendering!), `GET /files/{id}/preview` (structured JSON preview for DOCX/XLSX/PPTX/CSV/code/transcript), `POST /files/youtube` `{url, project_id?, conversation_id?}`, `POST /files/search` `{query, project_id?, file_ids?, top_k?}`, `DELETE /files/{id}`
- Media: `GET /media`, `GET /media/capabilities`, `GET /media/{id}/raw`, `DELETE /media/{id}`, `POST /media/image` `{prompt, model?, size?, style?}`, `POST /media/image/edit` (multipart/base64 image + mask + prompt), `POST /media/video` `{prompt, model?, image_base64?, duration?}`, `POST /media/audio` `{prompt, model?, duration?}`, `POST /media/podcast` `{file_ids?, text?, topic?, host_a_voice?, host_b_voice?, model_id?}`, `POST /media/chart` `{data_csv_or_json, goal?, model_id?}`
- Voice: `GET /voice/voices`, `POST /voice/tts` `{text, voice?, engine?}` -> audio/mpeg, `POST /voice/stt` (multipart audio), `POST /voice/translate` `{text, target_lang, source_lang?, model_id?}`, `POST /voice/vision-frame` `{image_base64, question, model_id?, session_context?}`, `WS /voice/duplex` (client sends `{type:"audio_text"|"frame"|"barge_in"|"config", ...}`, server streams `{type:"state"|"transcript"|"thought"|"token"|"audio_chunk"|"done"|"error", ...}`)

## MCP (`/api/v1/mcp`), Connectors (`/api/v1/connectors`), Sandbox (`/api/v1/sandbox`), Browser (`/api/v1/browser`)
- MCP: `GET/POST /mcp/servers`, `PATCH/DELETE /mcp/servers/{id}`, `POST /mcp/servers/{id}/connect`, `POST /mcp/servers/{id}/call` `{tool_name, arguments}`, `GET /mcp/tools`
- Connectors: `GET /connectors`, `PUT /connectors/{key}` `{credentials, settings}`, `POST /connectors/{key}/test`, `DELETE /connectors/{key}`
- Sandbox: `GET /sandbox/status`, `POST /sandbox/execute` `{language: "python"|"node", code, timeout?}`, `GET /sandbox/files?path=`, `POST /sandbox/files/read` `{path}`, `POST /sandbox/files/write` `{path, content, note?}` (HITL approval!), `POST /sandbox/terminal` `{command, cwd?}` (HITL approval!), `POST /sandbox/git` `{action: "status"|"diff"|"log"|"commit", message?, cwd?}`
- Browser: `GET /browser/status`, `POST /browser/run` `{url, goal, model_id?, max_steps?}`, `GET /browser/runs`, `GET /browser/runs/{id}`
