export type ThemeMode = "dark" | "light";

export type ActiveNav =
  | "chat"
  | "swarm"
  | "research"
  | "media"
  | "projects"
  | "assistants"
  | "mcp"
  | "sandbox"
  | "scheduler"
  | "memory"
  | "settings";

export type ThinkingEffort = "low" | "medium" | "high" | "max";
export type ChatMode = "chat" | "swarm" | "research" | "code";
export type VoiceMode = "duplex" | "camera" | "screen" | "translate";

export interface User {
  id: string;
  email: string;
  name: string;
  role: "admin" | "member" | string;
  avatar_url?: string | null;
  is_active?: boolean;
  about_user: string;
  response_style: string;
  memory_enabled: boolean;
  preferences: Record<string, unknown>;
  created_at?: string;
  updated_at?: string;
}

export interface AuthResponse {
  access_token: string;
  refresh_token: string;
  user: User;
}

export interface AuthStatus {
  has_users: boolean;
  allow_open_registration: boolean;
  db_capabilities?: Record<string, unknown>;
  freellmapi_url?: string;
  agy_byom_enabled?: boolean;
}

export interface Provider {
  id: string;
  name: string;
  kind: "openai" | "freellmapi" | "gemini" | "agy-byom" | "anthropic" | "ollama" | string;
  base_url: string;
  is_system: boolean;
  is_enabled: boolean;
  extra_headers?: Record<string, unknown>;
  cached_models?: Array<Record<string, unknown>>;
  last_synced_at?: string | null;
  created_at?: string;
}

export interface ProviderSummary {
  id: string;
  name: string;
  kind: string;
  is_enabled: boolean;
  model_count?: number;
  status?: string;
  last_synced_at?: string | null;
}

export interface ModelInfo {
  id: string;
  label: string;
  provider_id: string;
  provider_name: string;
  provider_kind: string;
  available: boolean;
  supports_vision: boolean;
  supports_tools: boolean;
  supports_reasoning: boolean;
  is_fast: boolean;
  context_window: number;
  owned_by?: string;
  source: "freellmapi" | "agy-byom" | "custom" | string;
}

export interface ModelsResponse {
  models: ModelInfo[];
  providers: ProviderSummary[];
  synced_at: string | null;
}

export interface Attachment {
  id?: string;
  file_id?: string;
  filename: string;
  mime_type?: string;
  file_kind?: string;
  size_bytes?: number;
  page_count?: number | null;
  url?: string;
}

export interface Citation {
  id: string | number;
  title: string;
  url?: string | null;
  file_id?: string | null;
  filename?: string | null;
  page_number?: number | null;
  snippet: string;
}

export interface ToolCall {
  id: string;
  name: string;
  status: "running" | "completed" | "error" | string;
  args?: Record<string, unknown> | unknown;
  result_preview?: string;
}

export interface Conversation {
  id: string;
  user_id?: string;
  project_id?: string | null;
  assistant_id?: string | null;
  title: string;
  summary?: string;
  model_id: string;
  mode: ChatMode | string;
  thinking_effort: ThinkingEffort | string;
  active_leaf_id?: string | null;
  is_pinned: boolean;
  is_archived: boolean;
  is_temporary: boolean;
  context_tokens_used: number;
  context_window_limit: number;
  metadata_json?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface Message {
  id: string;
  conversation_id: string;
  parent_id?: string | null;
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  thought_process?: string;
  model_id?: string | null;
  quoted_text?: string | null;
  attachments: Attachment[];
  citations: Citation[];
  tool_calls: ToolCall[];
  follow_ups: string[];
  metadata_json?: Record<string, unknown>;
  token_count?: number;
  feedback?: 1 | -1 | null;
  feedback_note?: string;
  created_at: string;
}

export interface ConversationDetailResponse {
  conversation: Conversation;
  messages: Message[];
  active_path_ids: string[];
  branches: Record<string, string[]>;
}

export interface Project {
  id: string;
  user_id?: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  system_instructions: string;
  default_model?: string | null;
  is_archived: boolean;
  file_count?: number;
  conversation_count?: number;
  created_at: string;
  updated_at: string;
}

export interface Assistant {
  id: string;
  user_id?: string;
  name: string;
  description: string;
  avatar: string;
  system_prompt: string;
  model_id?: string | null;
  temperature: number;
  thinking_effort: ThinkingEffort | string;
  enabled_tools: string[];
  file_ids: string[];
  starter_prompts: string[];
  is_public: boolean;
  share_token?: string | null;
  created_at: string;
  updated_at: string;
}

export type ArtifactKind =
  | "markdown"
  | "html"
  | "react"
  | "svg"
  | "mermaid"
  | "latex"
  | "code"
  | "chart"
  | "table"
  | "document"
  | string;

export interface Artifact {
  id: string;
  user_id?: string;
  conversation_id?: string | null;
  title: string;
  kind: ArtifactKind;
  language: string;
  current_content: string;
  current_version: number;
  metadata_json?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface ArtifactVersion {
  id: string;
  artifact_id: string;
  version: number;
  content: string;
  note: string;
  created_at: string;
}

export interface FileRecord {
  id: string;
  user_id?: string;
  project_id?: string | null;
  conversation_id?: string | null;
  filename: string;
  storage_path?: string;
  mime_type: string;
  file_kind:
    | "pdf"
    | "docx"
    | "xlsx"
    | "pptx"
    | "image"
    | "audio"
    | "video"
    | "code"
    | "archive"
    | "text"
    | string;
  size_bytes: number;
  page_count?: number | null;
  extracted_text?: string;
  index_status: "pending" | "indexed" | "failed" | string;
  metadata_json?: Record<string, unknown>;
  created_at: string;
}

export interface FilePreviewData {
  id?: string;
  filename?: string;
  file_kind?: string;
  mime_type?: string;
  text?: string;
  html?: string;
  language?: string;
  sheets?: Array<{ name: string; rows: Array<Array<string | number | boolean | null>> }>;
  slides?: Array<{ index: number; title?: string; text?: string; notes?: string; bullets?: string[] }>;
  transcript?: Array<{ start?: number; text: string }>;
  page_count?: number | null;
  metadata?: Record<string, unknown>;
}

export interface ShareLink {
  id: string;
  token: string;
  user_id?: string;
  resource_type: "conversation" | "artifact" | "assistant" | string;
  resource_id: string;
  title: string;
  visibility: "public" | "unlisted" | string;
  is_active: boolean;
  expires_at?: string | null;
  share_url?: string;
  created_at: string;
}

export interface SharePublicResponse {
  share: ShareLink;
  resource_type: "conversation" | "artifact" | "assistant" | string;
  conversation?: Conversation;
  messages?: Message[];
  artifact?: Artifact;
  assistant?: Assistant;
  data?: unknown;
}

export interface MemoryItem {
  id: string;
  user_id?: string;
  category: "preference" | "fact" | "tech_stack" | "style" | "general" | string;
  content: string;
  source_conversation_id?: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  server_id?: string;
  server_name?: string;
}

export interface McpServer {
  id: string;
  user_id?: string;
  name: string;
  transport: "stdio" | "sse" | "streamable_http" | string;
  command: string;
  args: string[];
  url: string;
  is_enabled: boolean;
  status: "connected" | "disconnected" | "error" | string;
  discovered_tools: McpTool[];
  last_error?: string;
  last_connected_at?: string | null;
  created_at: string;
}

export interface ConnectorInfo {
  id?: string;
  connector_key: string;
  key?: string;
  name?: string;
  description?: string;
  category?: string;
  status: "not_configured" | "configured" | "connected" | "error" | string;
  settings_json?: Record<string, unknown>;
  required_fields?: Array<{ key: string; label: string; secret?: boolean; placeholder?: string }>;
  last_tested_at?: string | null;
  last_error?: string;
  updated_at?: string;
}

export interface SwarmStep {
  agent?: string;
  role?: string;
  round?: number;
  content?: string;
  thought?: string;
  status?: string;
  timestamp?: string;
  [key: string]: unknown;
}

export interface SwarmSource {
  id?: string | number;
  title: string;
  url?: string;
  snippet?: string;
  [key: string]: unknown;
}

export interface SwarmRun {
  id: string;
  user_id?: string;
  conversation_id?: string | null;
  task: string;
  mode: "swarm" | "research" | string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | string;
  agent_config?: Record<string, unknown>;
  steps: SwarmStep[];
  sources: SwarmSource[];
  final_output: string;
  error?: string;
  created_at: string;
  completed_at?: string | null;
}

export interface BackgroundJob {
  id: string;
  user_id?: string;
  job_type: "swarm" | "research" | "podcast" | "ingest" | "video" | "schedule" | string;
  title: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | string;
  progress: number;
  status_message: string;
  result_json?: Record<string, unknown>;
  error?: string;
  created_at: string;
  updated_at: string;
}

export interface ApprovalRequest {
  id: string;
  user_id?: string;
  action_type: "shell_command" | "file_write" | "file_delete" | "browser_submit" | "mcp_tool" | string;
  title: string;
  payload: Record<string, unknown>;
  status: "pending" | "approved" | "rejected" | string;
  decision_note?: string;
  created_at: string;
  resolved_at?: string | null;
}

export interface ScheduledTask {
  id: string;
  user_id?: string;
  name: string;
  prompt: string;
  cron_expression: string;
  model_id: string;
  mode: "chat" | "research" | "swarm" | string;
  is_enabled: boolean;
  last_run_at?: string | null;
  last_result?: string;
  last_status: string;
  run_history: Array<Record<string, unknown>>;
  created_at: string;
}

export interface MediaItem {
  id: string;
  user_id?: string;
  media_type: "image" | "video" | "audio" | "podcast" | "tts" | string;
  prompt: string;
  model_id: string;
  file_path?: string;
  mime_type: string;
  status: "running" | "completed" | "unavailable" | "failed" | string;
  metadata_json?: Record<string, unknown>;
  url?: string;
  created_at: string;
}

export interface MediaCapabilities {
  image?: boolean;
  video?: boolean;
  audio?: boolean;
  podcast?: boolean;
  tts?: boolean;
  providers?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface VoiceInfo {
  id: string;
  name: string;
  locale?: string;
  gender?: string;
  engine?: string;
}

export interface SandboxStatus {
  available: boolean;
  python?: boolean;
  node?: boolean;
  workspace_root?: string;
  [key: string]: unknown;
}

export interface BrowserRun {
  id: string;
  url: string;
  goal: string;
  status: string;
  steps?: Array<Record<string, unknown>>;
  result?: string;
  screenshot_url?: string;
  created_at?: string;
}

export interface ToastItem {
  id: string;
  title: string;
  description?: string;
  variant: "info" | "success" | "warning" | "error";
}
