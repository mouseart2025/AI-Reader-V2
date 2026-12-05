import { useState } from "react"
import { saveOllamaContextWindow } from "@/api/client"
import { Button } from "@/components/ui/button"

export function OllamaContextSetting({ limit, onSave }: {
  limit: number | null
  onSave: (limit: number | null) => void
}) {
  const preset = limit == null || limit === 16384 ? "default" : limit === 32768 ? "32k" : "custom"
  const [mode, setMode] = useState(preset)
  const [custom, setCustom] = useState(preset === "custom" ? String(limit) : "")
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState("")
  const [error, setError] = useState("")
  const value = mode === "default" ? null : mode === "32k" ? 32768 : Number(custom)

  return (
    <form className="space-y-2" onSubmit={async (event) => {
      event.preventDefault()
      setSaving(true)
      setFeedback("")
      setError("")
      try {
        const saved = await saveOllamaContextWindow(value)
        onSave(saved.limit)
        setFeedback(saved.effective == null ? "已保存" : `已保存，当前模型使用 ${saved.effective} tokens`)
      } catch {
        setError("保存失败，请重试")
      } finally {
        setSaving(false)
      }
    }}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="text-sm" htmlFor="ollama-context">章节分析上下文上限</label>
        <div className="flex flex-wrap items-center gap-2">
          <select id="ollama-context" className="rounded border bg-background px-2 py-1 text-sm"
            value={mode} disabled={saving} onChange={(e) => { setMode(e.target.value); setError(""); setFeedback("") }}>
            <option value="default">16K（默认）</option>
            <option value="32k">32K</option>
            <option value="custom">自定义</option>
          </select>
          {mode === "custom" && (
            <label className="flex items-center gap-1 text-sm">
              <input type="number" aria-label="自定义上下文 token 数" min={1} max={2147483647}
                step={1} required disabled={saving} value={custom} placeholder="65536"
                className="w-28 rounded border bg-background px-2 py-1"
                onChange={(e) => { setCustom(e.target.value); setError(""); setFeedback("") }} />
              tokens
            </label>
          )}
          <Button type="submit" variant="outline" size="sm" disabled={saving || value === limit}>
            {saving ? "保存中…" : "保存"}
          </Button>
        </div>
      </div>
      {feedback && <p role="status" className="text-sm">{feedback}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </form>
  )
}
