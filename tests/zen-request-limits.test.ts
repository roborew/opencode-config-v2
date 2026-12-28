import { readFileSync } from "node:fs"
import { parse } from "jsonc-parser"
import { describe, expect, it } from "vitest"

// ADR 0019: a dead Zen request must fail on its own, whichever way it stalls.
describe("Zen request limits (ADR 0019)", () => {
  const config = parse(readFileSync("opencode.jsonc", "utf8"), [], { allowTrailingComma: true })
  const settings = config.providers.opencode.settings

  it("limits the wait for headers, the gap between chunks and the whole request", () => {
    for (const key of ["headerTimeout", "chunkTimeout", "timeout"]) {
      expect(settings[key], key).toBeTypeOf("number")
      expect(settings[key], key).toBeGreaterThan(0)
    }
  })

  it("leaves the whole request longer than either shorter limit", () => {
    expect(settings.timeout).toBeGreaterThan(Math.max(settings.headerTimeout, settings.chunkTimeout))
  })

  it("covers the provider build runs on", () => {
    expect(config.agents.build.model).toMatch(/^opencode\//)
    expect(config.model).toMatch(/^opencode\//)
  })
})
