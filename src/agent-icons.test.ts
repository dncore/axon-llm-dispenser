import { describe, expect, it } from "vitest";
import { AGENT_LOGOS } from "./agent-icons";
import { INVENTORY_TOOLS } from "./core/provider-inventory";

describe("agent-icons", () => {
  it("每个 Agent 都有品牌图标(内联 SVG)且互不重复", () => {
    const svgs = INVENTORY_TOOLS.map((tool) => {
      const logo = AGENT_LOGOS[tool];
      expect(logo, tool).toBeTruthy();
      expect(logo.viewBox, tool).toBeTruthy();
      // 矢量图标用 <path>;Hermes 官方女孩头像内嵌 64px PNG(<image>)
      expect(logo.svg, tool).toMatch(/<(path|image)[\s>]/);
      return logo.svg;
    });
    expect(new Set(svgs).size).toBe(INVENTORY_TOOLS.length);
  });
});
