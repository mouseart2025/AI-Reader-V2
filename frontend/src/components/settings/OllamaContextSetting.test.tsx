import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { saveOllamaContextWindow } from "@/api/client"
import { OllamaContextSetting } from "./OllamaContextSetting"

vi.mock("@/api/client", () => ({ saveOllamaContextWindow: vi.fn() }))

it("defaults to 16K and saves preset and custom token limits", async () => {
  vi.mocked(saveOllamaContextWindow).mockImplementation(async (limit) => ({ limit, effective: limit }))
  const onSave = vi.fn()
  render(<OllamaContextSetting limit={null} onSave={onSave} />)
  const select = screen.getByRole("combobox", { name: "章节分析上下文上限" })
  expect(select).toHaveDisplayValue("16K（默认）")
  fireEvent.change(select, { target: { value: "32k" } })
  fireEvent.click(screen.getByRole("button", { name: "保存" }))
  await waitFor(() => expect(onSave).toHaveBeenCalledWith(32768))
  fireEvent.change(select, { target: { value: "custom" } })
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "70000" } })
  fireEvent.click(screen.getByRole("button", { name: "保存" }))
  await waitFor(() => expect(onSave).toHaveBeenCalledWith(70000))
})
