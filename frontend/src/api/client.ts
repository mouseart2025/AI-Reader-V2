import type {
  AnalysisStats,
  AnalysisTask,
  AnalyzeRequest,
  Chapter,
  ChapterContent,
  ChapterEntity,
  ChatMessage,
  CleanAndReSplitRequest,
  CloudConfig,
  ConfirmImportRequest,
  Conversation,
  EntityDictionaryMerge,
  EntityDictionaryResponse,
  EntitySummary,
  EntityOverride,
  EntityType,
  EnvironmentCheck,
  HierarchyRebuildResult,
  ImportPreview,
  MapData,
  Novel,
  NovelsListResponse,
  OverrideType,
  PrescanStatusResponse,
  ReSplitRequest,
  SplitModesResponse,
  UploadPreviewResponse,
  UserState,
  WorldStructureData,
  WorldStructureOverride,
} from "./types"
import { isTauri, getSidecarBaseUrl, sidecarAuthHeaders } from "./sidecarBridge"

function getBase(): string {
  if (isTauri) return `${getSidecarBaseUrl()}/api`
  return "/api"
}

/**
 * FastAPI puts the actionable message in `detail`; `statusText` is usually
 * empty in Chromium. Showing only "API error: 503" hid the upstream cause
 * (e.g. a 400 about an unsupported parameter), which made field debugging
 * impossible from the UI.
 */
async function describeApiError(res: Response): Promise<string> {
  let detail = ""
  try {
    const body: unknown = await res.clone().json()
    if (typeof body === "object" && body !== null && "detail" in body) {
      const value = (body as { detail?: unknown }).detail
      if (typeof value === "string") detail = value
      else if (value !== undefined && value !== null) detail = JSON.stringify(value)
    }
  } catch {
    // Non-JSON body (proxy error page / empty body) — keep the status line.
  }
  const head = `API error: ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`
  return detail ? `${head} — ${detail}` : head
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${getBase()}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...sidecarAuthHeaders(),
      ...(init?.headers as Record<string, string> | undefined),
    },
  })
  if (!res.ok) {
    throw new Error(await describeApiError(res))
  }
  return res.json() as Promise<T>
}

export function fetchNovels(): Promise<NovelsListResponse> {
  return apiFetch<NovelsListResponse>("/novels")
}

export function fetchNovel(novelId: string): Promise<Novel> {
  return apiFetch<Novel>(`/novels/${novelId}`)
}

export function deleteNovel(novelId: string): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(`/novels/${novelId}`, { method: "DELETE" })
}

export async function uploadNovel(file: File): Promise<UploadPreviewResponse> {
  const form = new FormData()
  form.append("file", file)
  const res = await fetch(`${getBase()}/novels/upload`, {
    method: "POST",
    headers: { ...sidecarAuthHeaders() },
    body: form,
  })
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.detail ?? `上传失败: ${res.status}`)
  }
  return res.json() as Promise<UploadPreviewResponse>
}

export function uploadNovelWithProgress(
  file: File,
  onProgress: (pct: number) => void,
): Promise<UploadPreviewResponse> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    const form = new FormData()
    form.append("file", file)

    xhr.upload.addEventListener("progress", (e) => {
      if (e.lengthComputable) {
        onProgress(Math.round((e.loaded / e.total) * 100))
      }
    })

    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as UploadPreviewResponse)
        } catch {
          reject(new Error("解析响应失败"))
        }
      } else {
        try {
          const body = JSON.parse(xhr.responseText)
          reject(new Error(body?.detail ?? `上传失败: ${xhr.status}`))
        } catch {
          reject(new Error(`上传失败: ${xhr.status}`))
        }
      }
    })

    xhr.addEventListener("error", () => reject(new Error("网络错误")))
    xhr.addEventListener("abort", () => reject(new Error("上传已取消")))

    xhr.open("POST", `${getBase()}/novels/upload`)
    // V-01：XHR 不会经过 apiFetch，需显式附带 sidecar 令牌（issue #68）
    for (const [k, v] of Object.entries(sidecarAuthHeaders())) {
      xhr.setRequestHeader(k, v)
    }
    xhr.send(form)
  })
}

export async function appendChapters(
  novelId: string,
  opts: { file?: File; text?: string },
): Promise<import("./types").AppendChaptersResponse> {
  const form = new FormData()
  if (opts.file) form.append("file", opts.file)
  if (opts.text) form.append("text", opts.text)
  const res = await fetch(`${getBase()}/novels/${novelId}/chapters/append`, {
    method: "POST",
    headers: { ...sidecarAuthHeaders() },
    body: form,
  })
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.detail ?? `追加失败: ${res.status}`)
  }
  return res.json() as Promise<import("./types").AppendChaptersResponse>
}

export function checkEnvironment(): Promise<EnvironmentCheck> {
  return apiFetch<EnvironmentCheck>("/settings/health-check")
}

export function startOllama(): Promise<{ success: boolean; error?: string }> {
  return apiFetch<{ success: boolean; error?: string }>("/settings/ollama/start", {
    method: "POST",
  })
}

export function fetchHardware(): Promise<import("./types").HardwareInfo> {
  return apiFetch<import("./types").HardwareInfo>("/settings/hardware")
}

export function fetchModelRecommendations(): Promise<{
  total_ram_gb: number
  recommendations: import("./types").ModelRecommendation[]
}> {
  return apiFetch("/settings/ollama/recommendations")
}

export function pullOllamaModel(
  model: string,
  onProgress: (data: { status: string; completed?: number; total?: number; error?: string }) => void,
  onDone: () => void,
  onError: (error: string) => void,
): () => void {
  const controller = new AbortController()
  fetch(`${getBase()}/settings/ollama/pull`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...sidecarAuthHeaders() },
    body: JSON.stringify({ model }),
    signal: controller.signal,
  })
    .then(async (res) => {
      if (!res.ok) throw new Error(`Pull failed: ${res.status}`)
      const reader = res.body?.getReader()
      if (!reader) throw new Error("No response body")
      const decoder = new TextDecoder()
      let buffer = ""
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split("\n")
        buffer = lines.pop() ?? ""
        for (const line of lines) {
          if (line.startsWith("data: ")) {
            try {
              const data = JSON.parse(line.slice(6))
              onProgress(data)
              if (data.status === "success") {
                onDone()
                return
              }
              if (data.status === "error") {
                onError(data.error ?? "未知错误")
                return
              }
            } catch { /* skip parse errors */ }
          }
        }
      }
      onDone()
    })
    .catch((err) => {
      if (err.name !== "AbortError") onError(err.message)
    })
  return () => controller.abort()
}

export function setDefaultModel(model: string): Promise<{ success: boolean; model: string }> {
  return apiFetch("/settings/ollama/default-model", {
    method: "POST",
    body: JSON.stringify({ model }),
  })
}

export function fetchCloudProviders(): Promise<{ providers: import("./types").CloudProvider[] }> {
  return apiFetch("/settings/cloud/providers")
}

/**
 * Cloud config plus catalogue health. `model_known === false` means the saved
 * model id is no longer in the preset list (e.g. `kimi-latest` retired in
 * 2026), so the UI can offer the new default before the next analysis fails.
 */
export interface CloudConfigWithCatalog extends CloudConfig {
  model_known?: boolean
  /** Still routed by the vendor but no longer listed by GET /models. */
  model_legacy?: boolean
  suggested_model?: string
}

export function fetchCloudConfig(): Promise<CloudConfigWithCatalog> {
  return apiFetch<CloudConfigWithCatalog>("/settings/cloud/config")
}

export function saveCloudConfig(config: {
  provider: string
  base_url: string
  model: string
  api_key: string
}): Promise<{ success: boolean; storage: string }> {
  return apiFetch("/settings/cloud/config", {
    method: "POST",
    body: JSON.stringify(config),
  })
}

export interface EmbeddingConfigResponse {
  provider: string
  base_url: string
  model: string
  dimensions: number
  has_api_key: boolean
  api_key_masked: string
  active_signature: string
}

export function fetchEmbeddingConfig(): Promise<EmbeddingConfigResponse> {
  return apiFetch("/settings/embedding/config")
}

export function saveEmbeddingConfig(config: {
  provider: string
  base_url: string
  model: string
  api_key: string
  dimensions: number
}): Promise<{ success: boolean; storage: string; index_warning: boolean }> {
  return apiFetch("/settings/embedding/config", {
    method: "POST",
    body: JSON.stringify(config),
  })
}

export interface CloudModelsResponse {
  models: string[]
  /** "live" = authoritative list from the provider; "catalogue" = fallback. */
  source: "live" | "catalogue"
  warning?: string
}

/** Ask the provider what it actually serves right now (P3 refresh). */
export function fetchCloudModels(
  params: { provider?: string; base_url?: string } = {},
): Promise<CloudModelsResponse> {
  const q = new URLSearchParams()
  if (params.provider) q.set("provider", params.provider)
  if (params.base_url) q.set("base_url", params.base_url)
  const qs = q.toString()
  return apiFetch<CloudModelsResponse>(`/settings/cloud/models${qs ? `?${qs}` : ""}`)
}

export function validateCloudApi(
  base_url: string,
  api_key: string,
  provider: string = "",
  model: string = "",
): Promise<{ valid: boolean; error?: string; warning?: string }> {
  return apiFetch("/settings/cloud/validate", {
    method: "POST",
    body: JSON.stringify({ base_url, api_key, provider, model }),
  })
}

export function fetchSettings(): Promise<{
  settings: {
    llm_provider: string
    llm_model: string
    ollama_base_url: string
    ollama_context_limit: number | null
    ollama_model: string
    required_model: string
  }
}> {
  return apiFetch("/settings")
}

export function saveOllamaContextWindow(limit: number | null): Promise<{ limit: number | null; effective: number | null }> {
  return apiFetch("/settings/ollama/context-window", {
    method: "PUT",
    body: JSON.stringify({ limit }),
  })
}

export function switchLlmMode(
  mode: string,
  ollamaModel?: string,
): Promise<{ success: boolean; mode: string; error?: string }> {
  return apiFetch("/settings/llm-mode", {
    method: "POST",
    body: JSON.stringify({ mode, ollama_model: ollamaModel }),
  })
}

export function fetchRunningTasks(): Promise<{ running_count: number }> {
  return apiFetch("/settings/running-tasks")
}

export function restoreDefaults(): Promise<{ success: boolean }> {
  return apiFetch("/settings/restore-defaults", { method: "POST" })
}

export function runModelBenchmark(): Promise<import("./types").BenchmarkResult> {
  return apiFetch("/settings/model-benchmark", { method: "POST" })
}

export function fetchBenchmarkHistory(): Promise<import("./types").BenchmarkRecord[]> {
  return apiFetch("/settings/model-benchmark/history")
}

export function deleteBenchmarkRecord(id: number): Promise<{ success: boolean }> {
  return apiFetch(`/settings/model-benchmark/history/${id}`, { method: "DELETE" })
}

export function fetchBudget(): Promise<import("./types").BudgetInfo> {
  return apiFetch("/settings/budget")
}

export function setBudget(monthlyCny: number): Promise<{ success: boolean; monthly_budget_cny: number }> {
  return apiFetch("/settings/budget", {
    method: "POST",
    body: JSON.stringify({ monthly_budget_cny: monthlyCny }),
  })
}

export function confirmImport(req: ConfirmImportRequest): Promise<Novel> {
  return apiFetch<Novel>("/novels/confirm", {
    method: "POST",
    body: JSON.stringify(req),
  })
}

export function fetchSplitModes(): Promise<SplitModesResponse> {
  return apiFetch<SplitModesResponse>("/novels/split-modes")
}

export function reSplitChapters(req: ReSplitRequest): Promise<UploadPreviewResponse> {
  return apiFetch<UploadPreviewResponse>("/novels/re-split", {
    method: "POST",
    body: JSON.stringify(req),
  })
}

export function inferPattern(req: { file_hash: string; split_points: number[] }): Promise<{
  inferred_regex: string | null
  match_count?: number
  message: string
  preview: UploadPreviewResponse
}> {
  return apiFetch("/novels/infer-pattern", {
    method: "POST",
    body: JSON.stringify(req),
  })
}

export function fetchRawText(fileHash: string): Promise<{ text: string }> {
  return apiFetch<{ text: string }>(`/novels/raw-text/${encodeURIComponent(fileHash)}`)
}

export function cleanAndResplit(req: CleanAndReSplitRequest): Promise<UploadPreviewResponse> {
  return apiFetch<UploadPreviewResponse>("/novels/clean-and-resplit", {
    method: "POST",
    body: JSON.stringify(req),
  })
}

// ── Chapters & Reading ───────────────────────────

export function fetchChapters(novelId: string): Promise<{ chapters: Chapter[] }> {
  return apiFetch(`/novels/${novelId}/chapters`)
}

export interface SearchResult {
  chapter_num: number
  title: string
  snippet: string
}

export function searchChapters(
  novelId: string,
  query: string,
): Promise<{ results: SearchResult[]; total: number }> {
  return apiFetch(`/novels/${novelId}/search?q=${encodeURIComponent(query)}`)
}

export function fetchChapterContent(
  novelId: string,
  chapterNum: number,
): Promise<ChapterContent> {
  return apiFetch(`/novels/${novelId}/chapters/${chapterNum}`)
}

export function excludeChapters(
  novelId: string,
  chapterNums: number[],
  excluded: boolean,
): Promise<{ chapters: Chapter[] }> {
  return apiFetch(`/novels/${novelId}/chapters/exclude`, {
    method: "PATCH",
    body: JSON.stringify({ chapter_nums: chapterNums, excluded }),
  })
}

export function fetchChapterEntities(
  novelId: string,
  chapterNum: number,
): Promise<{ entities: ChapterEntity[] }> {
  return apiFetch(`/novels/${novelId}/chapters/${chapterNum}/entities`)
}

export function fetchUserState(novelId: string): Promise<UserState> {
  return apiFetch(`/novels/${novelId}/user-state`)
}

export function saveUserState(
  novelId: string,
  state: { last_chapter: number; scroll_position?: number },
): Promise<{ ok: boolean }> {
  return apiFetch(`/novels/${novelId}/user-state`, {
    method: "PUT",
    body: JSON.stringify(state),
  })
}

// ── Bookmarks ─────────────────────────────────

export function fetchBookmarks(novelId: string): Promise<import("./types").Bookmark[]> {
  return apiFetch<{ bookmarks: import("./types").Bookmark[] }>(`/novels/${novelId}/bookmarks`)
    .then((r) => r.bookmarks)
}

export function addBookmark(
  novelId: string,
  chapterNum: number,
  scrollPosition: number,
  note?: string,
): Promise<import("./types").Bookmark> {
  return apiFetch(`/novels/${novelId}/bookmarks`, {
    method: "POST",
    body: JSON.stringify({ chapter_num: chapterNum, scroll_position: scrollPosition, note: note ?? "" }),
  })
}

export function deleteBookmark(bookmarkId: number): Promise<{ ok: boolean }> {
  return apiFetch(`/bookmarks/${bookmarkId}`, { method: "DELETE" })
}

// ── Annotations ───────────────────────────────

export function fetchAnnotations(novelId: string): Promise<import("./types").Annotation[]> {
  return apiFetch<{ annotations: import("./types").Annotation[] }>(`/novels/${novelId}/annotations`)
    .then((r) => r.annotations)
}

export function createAnnotation(
  novelId: string,
  data: {
    chapter_num: number
    start_offset: number
    end_offset: number
    anchor_text: string
    color: string
    note: string
  },
): Promise<import("./types").Annotation> {
  return apiFetch(`/novels/${novelId}/annotations`, {
    method: "POST",
    body: JSON.stringify(data),
  })
}

export function updateAnnotation(
  annotationId: number,
  data: { color?: string; note?: string },
): Promise<import("./types").Annotation> {
  return apiFetch(`/annotations/${annotationId}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  })
}

export function deleteAnnotation(annotationId: number): Promise<{ ok: boolean }> {
  return apiFetch(`/annotations/${annotationId}`, { method: "DELETE" })
}

// ── Novel Stats ─────────────────────────────────

export interface NovelStats {
  novel_id: string
  chapters: { total: number; analyzed: number; excluded: number }
  entities: { person: number; location: number; item: number; org: number; concept: number; total: number }
  llm_models: string[]
  total_extraction_ms: number
  synopsis: string | null
}

export function fetchNovelStats(novelId: string): Promise<NovelStats> {
  return apiFetch<NovelStats>(`/novels/${novelId}/stats`)
}

export function fetchSynopsis(novelId: string): Promise<{ synopsis: string | null }> {
  return apiFetch(`/novels/${novelId}/synopsis`)
}

export function updateSynopsis(novelId: string, synopsis: string): Promise<{ synopsis: string | null }> {
  return apiFetch(`/novels/${novelId}/synopsis`, {
    method: "PUT",
    body: JSON.stringify({ synopsis }),
  })
}

export function generateSynopsis(novelId: string): Promise<{ synopsis: string | null }> {
  return apiFetch(`/novels/${novelId}/synopsis/generate`, { method: "POST" })
}

// ── Entities ─────────────────────────────────────

export function fetchEntities(
  novelId: string,
  type?: string,
): Promise<{ entities: EntitySummary[]; alias_map: Record<string, string> }> {
  const params = type ? `?type=${type}` : ""
  return apiFetch(`/novels/${novelId}/entities${params}`)
}

export function fetchEntityProfile(
  novelId: string,
  name: string,
  type?: string,
): Promise<Record<string, unknown>> {
  const params = type ? `?type=${type}` : ""
  return apiFetch(`/novels/${novelId}/entities/${encodeURIComponent(name)}${params}`)
}

// ── Entity alias overrides (manual merge/split) ──────

/** POST/DELETE that surfaces the backend's Chinese `detail` message on failure. */
async function overrideRequest<T>(path: string, init: RequestInit): Promise<T> {
  const res = await fetch(`${getBase()}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...sidecarAuthHeaders(),
      ...(init.headers as Record<string, string> | undefined),
    },
  })
  if (!res.ok) {
    let detail = `${res.status}`
    try {
      const body = await res.json()
      if (body?.detail) detail = body.detail
    } catch {
      /* keep status code */
    }
    throw new Error(detail)
  }
  return res.json() as Promise<T>
}

export function listEntityOverrides(novelId: string): Promise<{ overrides: EntityOverride[] }> {
  return apiFetch(`/novels/${novelId}/entity-overrides`)
}

export function mergeAliases(
  novelId: string,
  members: string[],
  canonical: string,
): Promise<{ status: string; override_id: number }> {
  return overrideRequest(`/novels/${novelId}/entity-overrides/merge`, {
    method: "POST",
    body: JSON.stringify({ members, canonical }),
  })
}

export function splitAliases(
  novelId: string,
  source: string,
  aliases: string[],
  to: string | null,
): Promise<{ status: string; override_id: number }> {
  return overrideRequest(`/novels/${novelId}/entity-overrides/split`, {
    method: "POST",
    body: JSON.stringify({ source, aliases, to }),
  })
}

export function renameEntity(
  novelId: string,
  source: string,
  to: string,
): Promise<{ status: string; override_id: number }> {
  return overrideRequest(`/novels/${novelId}/entity-overrides/rename`, {
    method: "POST",
    body: JSON.stringify({ source, to }),
  })
}

export function conceptRename(novelId: string, name: string, to: string) {
  return overrideRequest<{ status: string; override_id: number }>(
    `/novels/${novelId}/entity-overrides/concept-rename`,
    { method: "POST", body: JSON.stringify({ name, to }) },
  )
}

export function conceptRecategory(novelId: string, name: string, to: string) {
  return overrideRequest<{ status: string; override_id: number }>(
    `/novels/${novelId}/entity-overrides/concept-recategory`,
    { method: "POST", body: JSON.stringify({ name, to }) },
  )
}

export function conceptDelete(novelId: string, name: string) {
  return overrideRequest<{ status: string; override_id: number }>(
    `/novels/${novelId}/entity-overrides/concept-delete`,
    { method: "POST", body: JSON.stringify({ name }) },
  )
}

export function hideEntity(novelId: string, name: string) {
  return overrideRequest<{ status: string; override_id: number }>(
    `/novels/${novelId}/entity-overrides/hide`,
    { method: "POST", body: JSON.stringify({ name }) },
  )
}

export function retypeEntity(novelId: string, name: string, to: EntityType) {
  return overrideRequest<{ status: string; override_id: number }>(
    `/novels/${novelId}/entity-overrides/retype`,
    { method: "POST", body: JSON.stringify({ name, to }) },
  )
}

export function deleteEntityOverride(
  novelId: string,
  overrideId: number,
): Promise<{ status: string }> {
  return overrideRequest(`/novels/${novelId}/entity-overrides/${overrideId}`, {
    method: "DELETE",
  })
}

// ── Visualization ────────────────────────────────

function rangeParams(start?: number, end?: number): string {
  const parts: string[] = []
  if (start != null) parts.push(`chapter_start=${start}`)
  if (end != null) parts.push(`chapter_end=${end}`)
  return parts.length > 0 ? `?${parts.join("&")}` : ""
}

export function fetchGraphData(
  novelId: string,
  start?: number,
  end?: number,
): Promise<Record<string, unknown>> {
  return apiFetch(`/novels/${novelId}/graph${rangeParams(start, end)}`)
}

export function fetchMapData(
  novelId: string,
  start?: number,
  end?: number,
  layerId?: string,
  layout?: "auto" | "geographic" | "layered",
): Promise<MapData> {
  let params = rangeParams(start, end)
  if (layerId) {
    params += (params ? "&" : "?") + `layer_id=${encodeURIComponent(layerId)}`
  }
  if (layout && layout !== "auto") {
    params += (params ? "&" : "?") + `layout=${encodeURIComponent(layout)}`
  }
  return apiFetch<MapData>(`/novels/${novelId}/map${params}`)
}

export function fetchWorldStructure(
  novelId: string,
): Promise<WorldStructureData> {
  return apiFetch<WorldStructureData>(`/novels/${novelId}/world-structure`)
}

export function fetchWorldStructureOverrides(
  novelId: string,
): Promise<{ overrides: WorldStructureOverride[] }> {
  return apiFetch(`/novels/${novelId}/world-structure/overrides`)
}

export function saveWorldStructureOverrides(
  novelId: string,
  overrides: { override_type: OverrideType; override_key: string; override_json: Record<string, unknown> }[],
): Promise<WorldStructureData> {
  return apiFetch<WorldStructureData>(`/novels/${novelId}/world-structure/overrides`, {
    method: "PUT",
    body: JSON.stringify({ overrides }),
  })
}

export function deleteWorldStructureOverride(
  novelId: string,
  overrideId: number,
): Promise<WorldStructureData> {
  return apiFetch<WorldStructureData>(`/novels/${novelId}/world-structure/overrides/${overrideId}`, {
    method: "DELETE",
  })
}

export function rebuildHierarchy(
  novelId: string,
  onProgress?: (message: string) => void,
): Promise<HierarchyRebuildResult> {
  return new Promise((resolve, reject) => {
    fetch(`${getBase()}/novels/${novelId}/world-structure/rebuild-hierarchy-v2`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...sidecarAuthHeaders() },
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(await describeApiError(res))
        const reader = res.body?.getReader()
        if (!reader) throw new Error("No response body")
        const decoder = new TextDecoder()
        let buffer = ""
        let done_received = false
        let result: HierarchyRebuildResult | null = null
         
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split("\n")
          buffer = lines.pop() ?? ""
          for (const line of lines) {
            if (!line.startsWith("data: ")) continue
            try {
              const data = JSON.parse(line.slice(6))
              if (data.stage === "done") {
                done_received = true
                result = data.result ?? { changes: [], summary: { total: 0 } }
              } else if (data.stage === "apply" || data.stage === "history") {
                done_received = true // v2 endpoint auto-applies
              } else if (data.stage === "error") {
                reject(new Error(data.message))
                return
              } else if (onProgress && data.message) {
                onProgress(data.message)
              }
            } catch { /* skip parse errors */ }
          }
        }
        if (done_received) resolve(result ?? { changes: [], summary: { total: 0 } } as unknown as HierarchyRebuildResult)
        else reject(new Error("未收到重建结果"))
      })
      .catch(reject)
  })
}

export function applyHierarchyChanges(
  novelId: string,
  changes: { location: string; new_parent: string | null }[],
  locationTiers?: Record<string, string>,
): Promise<{
  status: string
  old_parent_count: number
  new_parent_count: number
  root_count: number
  roots: string[]
}> {
  return apiFetch(`/novels/${novelId}/world-structure/apply-hierarchy-changes`, {
    method: "POST",
    body: JSON.stringify({ changes, location_tiers: locationTiers }),
  })
}

export function spatialCompletion(
  novelId: string,
  onProgress?: (message: string) => void,
): Promise<{ relations_added: number; layer_changes: number }> {
  return new Promise((resolve, reject) => {
    fetch(`${getBase()}/novels/${novelId}/world-structure/spatial-completion`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...sidecarAuthHeaders() },
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(await describeApiError(res))
        const reader = res.body?.getReader()
        if (!reader) throw new Error("No response body")
        const decoder = new TextDecoder()
        let buffer = ""
        let result: { relations_added: number; layer_changes: number } | null = null
         
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split("\n")
          buffer = lines.pop() ?? ""
          for (const line of lines) {
            if (!line.startsWith("data: ")) continue
            try {
              const data = JSON.parse(line.slice(6))
              if (data.stage === "done") {
                result = data.result ?? { relations_added: 0, layer_changes: 0 }
              } else if (data.stage === "error") {
                reject(new Error(data.message))
                return
              } else if (onProgress && data.message) {
                onProgress(data.message)
              }
            } catch { /* skip parse errors */ }
          }
        }
        if (result) resolve(result)
        else reject(new Error("未收到补全结果"))
      })
      .catch(reject)
  })
}

export function saveLocationOverride(
  novelId: string,
  locationName: string,
  x: number,
  y: number,
  opts?: { constraint_type?: string; locked_parent?: string | null },
): Promise<{ status: string; message: string }> {
  return apiFetch(`/novels/${novelId}/map/layout/${encodeURIComponent(locationName)}`, {
    method: "PUT",
    body: JSON.stringify({ x, y, ...opts }),
  })
}

export function saveGeoLocationOverride(
  novelId: string,
  locationName: string,
  lat: number,
  lng: number,
  opts?: { constraint_type?: string; locked_parent?: string | null },
): Promise<{ status: string; message: string }> {
  return apiFetch(`/novels/${novelId}/map/layout/${encodeURIComponent(locationName)}`, {
    method: "PUT",
    body: JSON.stringify({ x: 0, y: 0, lat, lng, ...opts }),
  })
}

export function fetchTimelineData(
  novelId: string,
  start?: number,
  end?: number,
): Promise<Record<string, unknown>> {
  return apiFetch(`/novels/${novelId}/timeline${rangeParams(start, end)}`)
}

export function fetchFactionsData(
  novelId: string,
  start?: number,
  end?: number,
): Promise<Record<string, unknown>> {
  return apiFetch(`/novels/${novelId}/factions${rangeParams(start, end)}`)
}

// ── Scenes (Screenplay Mode) ─────────────────────

export function fetchChapterScenes(
  novelId: string,
  chapterNum: number,
): Promise<import("./types").ChapterScenesResponse> {
  return apiFetch(`/novels/${novelId}/scenes/${chapterNum}`)
}

// ── Analysis ──────────────────────────────────

export function fetchCostEstimate(
  novelId: string,
  chapterStart?: number,
  chapterEnd?: number,
): Promise<import("./types").CostEstimate> {
  const params = rangeParams(chapterStart, chapterEnd)
  return apiFetch(`/novels/${novelId}/analyze/estimate${params}`)
}

export function startAnalysis(
  novelId: string,
  req?: AnalyzeRequest,
): Promise<{ task_id: string; status: string }> {
  return apiFetch(`/novels/${novelId}/analyze`, {
    method: "POST",
    body: JSON.stringify(req ?? {}),
  })
}

export function patchAnalysisTask(
  taskId: string,
  status: "paused" | "running" | "cancelled",
): Promise<{ task_id: string; status: string }> {
  return apiFetch(`/analysis/${taskId}`, {
    method: "PATCH",
    body: JSON.stringify({ status }),
  })
}

export function getAnalysisTask(taskId: string): Promise<AnalysisTask> {
  return apiFetch<AnalysisTask>(`/analysis/${taskId}`)
}

export function getLatestAnalysisTask(
  novelId: string,
): Promise<{
  task: AnalysisTask | null
  stats: AnalysisStats | null
  quality: import("./types").AnalysisQualitySummary | null
  timing: import("./types").AnalysisTimingStats | null
  failed_chapters: import("./types").FailedChapter[]
  retry_progress: { total: number; done: number; current_chapter: number } | null
}> {
  return apiFetch(`/novels/${novelId}/analysis/latest`)
}

export function clearAnalysisData(
  novelId: string,
): Promise<{ ok: boolean; message: string }> {
  return apiFetch(`/novels/${novelId}/analysis`, { method: "DELETE" })
}

export function retryFailedChapters(
  novelId: string,
): Promise<{ retried: number; succeeded: number; failed: number }> {
  return apiFetch(`/novels/${novelId}/analysis/retry-failed`, { method: "POST" })
}

export function fetchActiveAnalyses(): Promise<{
  items: { novel_id: string; status: "running" | "paused" }[]
}> {
  return apiFetch(`/analysis/active`)
}

export function fetchCostDetail(
  novelId: string,
): Promise<import("./types").CostDetailResponse> {
  return apiFetch(`/novels/${novelId}/analysis/cost-detail`)
}

export function costDetailCsvUrl(novelId: string): string {
  return `${getBase()}/novels/${novelId}/analysis/cost-detail/csv`
}

export function fetchAnalysisRecords(): Promise<{
  records: import("./types").AnalysisRecord[]
}> {
  return apiFetch(`/settings/analysis-records`)
}

// ── Analysis Passes (独立二审, multi-pass MVP) ──────

export function fetchPasses(
  novelId: string,
): Promise<{ passes: import("./types").AnalysisPass[] }> {
  return apiFetch(`/novels/${novelId}/passes`)
}

export function startPass(
  novelId: string,
  req?: { model_override?: string | null },
): Promise<{ pass_id: string; status: string }> {
  return overrideRequest(`/novels/${novelId}/passes`, {
    method: "POST",
    body: JSON.stringify(req ?? {}),
  })
}

export function fetchPassDiff(
  novelId: string,
  passId: string,
  chapter: number,
): Promise<import("./types").PassChapterDiff> {
  return apiFetch(
    `/novels/${novelId}/passes/${passId}/diff?chapter=${chapter}`,
  )
}

export function pausePass(
  novelId: string,
  passId: string,
): Promise<{ pass_id: string; status: string }> {
  return overrideRequest(`/novels/${novelId}/passes/${passId}/pause`, {
    method: "POST",
  })
}

export function resumePass(
  novelId: string,
  passId: string,
): Promise<{ pass_id: string; status: string }> {
  return overrideRequest(`/novels/${novelId}/passes/${passId}/resume`, {
    method: "POST",
  })
}

export function cancelPass(
  novelId: string,
  passId: string,
): Promise<{ pass_id: string; status: string }> {
  return overrideRequest(`/novels/${novelId}/passes/${passId}/cancel`, {
    method: "POST",
  })
}

export function deletePass(
  novelId: string,
  passId: string,
): Promise<{ status: string }> {
  return overrideRequest(`/novels/${novelId}/passes/${passId}`, {
    method: "DELETE",
  })
}

/** 人工裁决一条 diff:只写 history 埋点,不改正式分析结果。 */
export function submitAdjudication(
  novelId: string,
  passId: string,
  req: {
    chapter: number
    entry_id: string
    verdict: import("./types").AdjudicationVerdict
  },
): Promise<{
  status: string
  chapter: number
  adjudication: { confirmed: number; rejected: number; neither?: number }
}> {
  return overrideRequest(`/novels/${novelId}/passes/${passId}/adjudications`, {
    method: "POST",
    body: JSON.stringify(req),
  })
}

// ── Prescan Dictionary ──────────────────────────

export function fetchPrescanStatus(
  novelId: string,
): Promise<PrescanStatusResponse> {
  return apiFetch<PrescanStatusResponse>(`/novels/${novelId}/prescan`)
}

export function triggerPrescan(
  novelId: string,
): Promise<{ status: string }> {
  return apiFetch(`/novels/${novelId}/prescan`, { method: "POST" })
}

export function fetchEntityDictionary(
  novelId: string,
  type?: string,
  limit?: number,
): Promise<EntityDictionaryResponse> {
  const parts: string[] = []
  if (type) parts.push(`type=${encodeURIComponent(type)}`)
  if (limit != null) parts.push(`limit=${limit}`)
  const qs = parts.length > 0 ? `?${parts.join("&")}` : ""
  return apiFetch<EntityDictionaryResponse>(`/novels/${novelId}/entity-dictionary${qs}`)
}

export function mergeEntityDictionary(
  novelId: string,
  source: string,
  target: string,
): Promise<{ status: string; merges: EntityDictionaryMerge[]; canonical: string; total: number }> {
  return apiFetch(`/novels/${novelId}/entity-dictionary/merge`, {
    method: "POST",
    body: JSON.stringify({ source, target }),
  })
}

export function unmergeEntityDictionary(
  novelId: string,
  source: string,
): Promise<{ status: string; merges: EntityDictionaryMerge[]; total: number }> {
  return apiFetch(
    `/novels/${novelId}/entity-dictionary/merge/${encodeURIComponent(source)}`,
    { method: "DELETE" },
  )
}

// ── Chat / Conversations ─────────────────────

export function fetchConversations(
  novelId: string,
): Promise<{ conversations: Conversation[] }> {
  return apiFetch(`/novels/${novelId}/conversations`)
}

export function createConversation(
  novelId: string,
  title?: string,
): Promise<Conversation> {
  return apiFetch(`/novels/${novelId}/conversations`, {
    method: "POST",
    body: JSON.stringify({ title: title ?? "新对话" }),
  })
}

export function deleteConversation(
  conversationId: string,
): Promise<{ ok: boolean }> {
  return apiFetch(`/conversations/${conversationId}`, { method: "DELETE" })
}

export function fetchMessages(
  conversationId: string,
): Promise<{ messages: ChatMessage[]; conversation: Conversation }> {
  return apiFetch(`/conversations/${conversationId}/messages`)
}

export function exportConversationUrl(conversationId: string): string {
  return `${getBase()}/conversations/${conversationId}/export`
}

// ── Encyclopedia ─────────────────────────────

export function fetchEncyclopediaStats(
  novelId: string,
): Promise<Record<string, unknown>> {
  return apiFetch(`/novels/${novelId}/encyclopedia`)
}

export function fetchEncyclopediaEntries(
  novelId: string,
  category?: string,
  sort?: string,
): Promise<{ entries: { name: string; type: string; category: string; definition: string; first_chapter: number; parent?: string | null; depth?: number }[] }> {
  const params: string[] = []
  if (category) params.push(`category=${category}`)
  if (sort) params.push(`sort=${sort}`)
  const qs = params.length > 0 ? `?${params.join("&")}` : ""
  return apiFetch(`/novels/${novelId}/encyclopedia/entries${qs}`)
}

export function fetchConceptDetail(
  novelId: string,
  name: string,
): Promise<Record<string, unknown>> {
  return apiFetch(`/novels/${novelId}/encyclopedia/${encodeURIComponent(name)}`)
}

export function fetchLocationSpatialSummary(
  novelId: string,
  name: string,
): Promise<{ source: string; target: string; relation_type: string; value: string; chapters: number[] }[]> {
  return apiFetch(`/novels/${novelId}/encyclopedia/${encodeURIComponent(name)}/spatial`)
}

export function fetchEntityScenes(
  novelId: string,
  name: string,
): Promise<{ chapter: number; index: number; title: string; location: string; emotional_tone: string; summary: string; role: string }[]> {
  return apiFetch(`/novels/${novelId}/encyclopedia/${encodeURIComponent(name)}/scenes`)
}

export function fetchLocationConflicts(
  novelId: string,
): Promise<Record<string, { type: string; severity: string; description: string; chapters: number[] }[]>> {
  return apiFetch(`/novels/${novelId}/encyclopedia/location-conflicts`)
}

// ── Series Bible ────────────────────────────────

export async function exportSeriesBible(
  novelId: string,
  req?: import("./types").SeriesBibleRequest,
): Promise<void> {
  const res = await fetch(`${getBase()}/novels/${novelId}/series-bible/export`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...sidecarAuthHeaders() },
    body: JSON.stringify(req ?? {}),
  })
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.detail ?? `导出失败: ${res.status}`)
  }
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  const defaultName = req?.format === "docx"
    ? "设定集.docx"
    : req?.format === "xlsx"
      ? "设定集.xlsx"
      : req?.format === "pdf"
        ? "设定集.pdf"
        : "设定集.md"
  a.download = decodeURIComponent(
    res.headers.get("Content-Disposition")?.match(/filename\*=UTF-8''(.+)/)?.[1] ?? defaultName,
  )
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

// ── Export / Import ─────────────────────────────

export function exportNovelUrl(novelId: string): string {
  return `${getBase()}/novels/${novelId}/export`
}

export function exportNovelAirUrl(novelId: string): string {
  return `${getBase()}/novels/${novelId}/export?format=air`
}

export function exportNovelMarkdownUrl(novelId: string): string {
  return `${getBase()}/novels/${novelId}/export?format=markdown`
}

export function exportAllConversationsUrl(novelId: string): string {
  return `${getBase()}/novels/${novelId}/conversations/export`
}

export async function previewImport(file: File): Promise<ImportPreview> {
  const form = new FormData()
  form.append("file", file)
  const res = await fetch(`${getBase()}/novels/import/preview`, {
    method: "POST",
    headers: { ...sidecarAuthHeaders() },
    body: form,
  })
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.detail ?? `Preview failed: ${res.status}`)
  }
  return res.json() as Promise<ImportPreview>
}

export async function confirmDataImport(
  file: File,
  overwrite: boolean = false,
): Promise<Record<string, unknown>> {
  const form = new FormData()
  form.append("file", file)
  const res = await fetch(
    `${getBase()}/novels/import/confirm?overwrite=${overwrite}`,
    { method: "POST", headers: { ...sidecarAuthHeaders() }, body: form },
  )
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.detail ?? `Import failed: ${res.status}`)
  }
  return res.json() as Promise<Record<string, unknown>>
}

// ── Full Backup ──────────────────────────────────

export function backupExportUrl(): string {
  return `${getBase()}/backup/export`
}

export async function downloadBackupExport(): Promise<void> {
  const res = await fetch(backupExportUrl(), { headers: { ...sidecarAuthHeaders() } })
  if (!res.ok) throw new Error(`备份导出失败: ${res.status}`)
  const blob = await res.blob()
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  const cd = res.headers.get("content-disposition")
  const match = cd?.match(/filename="?([^"]+)"?/)
  a.download = match?.[1] ?? "ai-reader-v2-backup.zip"
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

export async function previewBackupImport(
  file: File,
): Promise<import("./types").BackupPreview> {
  const form = new FormData()
  form.append("file", file)
  const res = await fetch(`${getBase()}/backup/import/preview`, {
    method: "POST",
    headers: { ...sidecarAuthHeaders() },
    body: form,
  })
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.detail ?? `预览失败: ${res.status}`)
  }
  return res.json() as Promise<import("./types").BackupPreview>
}

export async function confirmBackupImport(
  file: File,
  conflictMode: "skip" | "overwrite" = "skip",
): Promise<import("./types").BackupImportResult> {
  const form = new FormData()
  form.append("file", file)
  const res = await fetch(
    `${getBase()}/backup/import/confirm?conflict_mode=${conflictMode}`,
    { method: "POST", headers: { ...sidecarAuthHeaders() }, body: form },
  )
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    throw new Error(body?.detail ?? `导入失败: ${res.status}`)
  }
  return res.json() as Promise<import("./types").BackupImportResult>
}
