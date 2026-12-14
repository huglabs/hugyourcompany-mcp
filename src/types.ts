export interface Document {
  id: string;
  title: string;
  slug: string;
  content: string;
  status: string;
  doc_type: string;
  tags: string[];
  created_at: string;
  updated_at: string;
}

export interface Collection {
  id: number;
  name: string;
  description: string;
  document_count: number;
}

export interface SearchHit {
  id: string;
  title: string;
  snippet: string;
  doc_type: string;
  tags: string[];
  score: number;
}

export interface ChatResponse {
  message: string;
  conversation_id: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

export interface APIError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  page: number;
  per_page: number;
  has_more: boolean;
}

export interface SearchParams {
  query: string;
  collection_id?: number;
  doc_type?: string;
  tags?: string[];
  limit?: number;
}

export interface ChatParams {
  message: string;
  conversation_id?: string;
  collection_id?: number;
  include_sources?: boolean;
}

// Knowledge Query types
export interface KnowledgeQueryParams {
  query: string;
  top_k?: number;
  generate_answer?: boolean;
}

export interface KnowledgeSource {
  document_id: string;
  document_title: string;
  chunk_text: string;
  relevance_score: number;
}

export interface KnowledgeQueryResponse {
  answer?: string;
  sources: KnowledgeSource[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

// Persona types
export interface Persona {
  id: number;
  name: string;
  slug: string;
  description?: string;
  icon?: string;
  avatar_url?: string;
  persona_type: string;
  is_default: boolean;
  created_at: string;
}

export interface PersonaDetail extends Persona {
  role_type?: string;
  tone?: string;
  target_audience?: string;
  writing_style?: string;
  ai_generated_prompt?: string;
  expertise_areas?: string[];
  is_active: boolean;
  total_generations: number;
  avg_rating?: number;
  updated_at: string;
}

export interface PersonaListResponse {
  data: Persona[];
  pagination: {
    has_more: boolean;
    total_count: number;
  };
}

// Document creation types
export interface UpdateDocumentParams {
  title?: string;
  content?: string;
  status?: 'draft' | 'published' | 'archived';
  doc_type?: 'guide' | 'tutorial' | 'reference' | 'faq' | 'api' | 'changelog';
  tags?: string[];
}

export interface CreateDocumentParams {
  title: string;
  content: string;
  doc_type?: 'guide' | 'tutorial' | 'reference' | 'faq' | 'api' | 'changelog';
  tags?: string[];
  status?: 'draft'; // Documents created via MCP are always draft
  collection_id?: number; // Target collection for permission checking
}

export type HintKind = 'read' | 'write' | 'destructive' | 'external';

export function hints(kind: HintKind, openWorld = kind === 'external') {
  return {
    readOnlyHint: kind === 'read',
    destructiveHint: kind === 'destructive',
    openWorldHint: openWorld,
  };
}
