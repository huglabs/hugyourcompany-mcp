import type {
  Document,
  Collection,
  SearchHit,
  ChatResponse,
  PaginatedResponse,
  SearchParams,
  ChatParams,
  KnowledgeQueryParams,
  KnowledgeQueryResponse,
  Persona,
  PersonaDetail,
  PersonaListResponse,
  CreateDocumentParams,
  UpdateDocumentParams,
} from './types.js';

export class HugYourCompanyClient {
  private baseUrl: string;
  private apiKey: string;
  /** The agent run this process works in, set by the bridge; the backend checks it belongs to the key. */
  readonly runId: string | undefined;

  constructor(apiKey: string, baseUrl = 'https://hugyc.io/api/v1', runId?: string) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.runId = runId?.trim() || undefined;
  }

  private async request<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<T> {
    const url = `${this.baseUrl}${endpoint}`;
    const headers = {
      'Authorization': `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
      ...(this.runId ? { 'X-HYC-Run': this.runId } : {}),
      ...options.headers,
    };

    // Add timeout to prevent indefinite hangs
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000); // 30 second timeout

    try {
      const response = await fetch(url, {
        ...options,
        headers,
        signal: controller.signal,
      });

      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(
          `API Error: ${response.status} - ${error.error?.message || error.message || response.statusText}`
        );
      }

      const text = response.status === 204 ? '' : await response.text();
      if (text.trim() === '') {
        return { ok: true } as T;
      }
      return JSON.parse(text) as T;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error(`API request timeout after 30 seconds: ${endpoint}`);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  // Collections
  async listCollections(): Promise<Collection[]> {
    return this.request<Collection[]>('/collections');
  }

  async getCollection(id: number): Promise<Collection> {
    return this.request<Collection>(`/collections/${id}`);
  }

  // Documents
  async listDocuments(
    collectionId?: number,
    page = 1,
    perPage = 20
  ): Promise<PaginatedResponse<Document>> {
    const params = new URLSearchParams({
      page: page.toString(),
      per_page: perPage.toString(),
    });
    if (collectionId) {
      params.set('collection_id', collectionId.toString());
    }
    return this.request<PaginatedResponse<Document>>(`/documents?${params}`);
  }

  async getDocument(id: string): Promise<Document> {
    return this.request<Document>(`/documents/${id}`);
  }

  async getDocumentBySlug(slug: string): Promise<Document> {
    return this.request<Document>(`/documents/slug/${slug}`);
  }

  // Search
  async search(params: SearchParams): Promise<SearchHit[]> {
    const filters: { doc_type?: string[]; tags?: string[] } = {};
    if (params.doc_type) filters.doc_type = [params.doc_type];
    if (params.tags && params.tags.length > 0) filters.tags = params.tags;
    return this.request<SearchHit[]>('/search', {
      method: 'POST',
      body: JSON.stringify({ query: params.query, limit: params.limit, filters }),
    });
  }

  // Chat
  async chat(params: ChatParams): Promise<ChatResponse> {
    return this.request<ChatResponse>('/chat', {
      method: 'POST',
      body: JSON.stringify({
        messages: [{ role: 'user', content: params.message }],
        conversation_id: params.conversation_id,
      }),
    });
  }

  // Health check
  async healthCheck(): Promise<{ status: string }> {
    return this.request<{ status: string }>('/health');
  }

  // Knowledge Query (RAG)
  async knowledgeQuery(params: KnowledgeQueryParams): Promise<KnowledgeQueryResponse> {
    return this.request<KnowledgeQueryResponse>('/knowledge/query', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  }

  // Personas (Agents)
  async listPersonas(type?: string, limit?: number): Promise<PersonaListResponse> {
    const queryParams = new URLSearchParams();
    if (type) {
      queryParams.set('type', type);
    }
    if (limit) {
      queryParams.set('limit', limit.toString());
    }
    const query = queryParams.toString();
    return this.request<PersonaListResponse>(`/personas${query ? `?${query}` : ''}`);
  }

  async getPersona(id: number): Promise<PersonaDetail> {
    return this.request<PersonaDetail>(`/personas/${id}`);
  }

  async updateDocument(id: string, params: UpdateDocumentParams): Promise<Document> {
    return this.request<Document>(`/documents/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(params),
    });
  }

  // Create Document
  async createDocument(params: CreateDocumentParams): Promise<Document> {
    return this.request<Document>('/documents', {
      method: 'POST',
      body: JSON.stringify(params),
    });
  }

  // Read-only GET against the work-management endpoints.
  async get(path: string, query: Record<string, string> = {}): Promise<unknown> {
    const qs = new URLSearchParams(query).toString();
    return this.request<unknown>(qs ? `${path}?${qs}` : path);
  }

  async send(method: string, path: string, body?: unknown): Promise<unknown> {
    return this.request<unknown>(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }

  // Migration import (ClickUp). kind: structure | tasks | relationships | attachments | docs
  async importBatch(
    kind: 'structure' | 'tasks' | 'relationships' | 'attachments' | 'docs',
    body: Record<string, unknown>,
    organizationId?: number
  ): Promise<unknown> {
    const query = organizationId ? `?organization_id=${organizationId}` : '';
    return this.request<unknown>(`/import/${kind}${query}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }
}
