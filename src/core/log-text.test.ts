import { describe, expect, it } from "vitest";
import { LOG_RULES, describeErrno, describeHttpStatus, humanizeBlock, humanizeLine } from "./log-text";

describe("规则表自测(每条规则的 example 即测试)", () => {
  for (const rule of LOG_RULES) {
    if (!rule.example) continue;
    it(`${rule.id}`, () => {
      const got = humanizeLine(rule.example!.raw, rule.when ?? "info");
      expect(got).toBe(rule.example!.out);
    });
  }
});

describe("humanizeLine 兼容性", () => {
  it("未知行返回 undefined(调用方保留原文,不猜)", () => {
    expect(humanizeLine("model_provider = axon, 2 个模型")).toBeUndefined();
    expect(humanizeLine("SomeTool: totally custom raw failure xyz")).toBeUndefined();
  });

  it("规则按 when 区分错误块/普通块", () => {
    // 普通块里不套用错误规则:该行原样保留
    expect(humanizeLine("读取失败 /x: Permission denied", "info")).toBeUndefined();
    expect(humanizeLine("读取失败 /x: Permission denied", "error")).toContain("没有写权限");
  });

  it("npm 噪音在普通模式丢弃,但错误块不受影响", () => {
    expect(humanizeLine("npm warn deprecated foo@1.0.0", "info")).toBeNull();
    expect(humanizeLine("npm error code E404", "error")).toContain("找不到这个包");
  });
});

describe("describeErrno / describeHttpStatus", () => {
  it("常见 errno", () => {
    expect(describeErrno("No such file or directory (os error 2)")).toContain("不存在");
    expect(describeErrno("Something odd")).toBeNull();
  });

  it("常见 HTTP 码", () => {
    expect(describeHttpStatus(401)).toContain("密钥无效");
    expect(describeHttpStatus(504)).toContain("服务器出错");
    expect(describeHttpStatus(418)).toBeNull();
  });
});

describe("humanizeBlock", () => {
  it("错误块:提取标签做标题,正文只留原因", () => {
    const b = humanizeBlock("error", ["Codex 配置: Error: 读取失败 /x/config.toml: No such file or directory (os error 2)"]);
    expect(b.tone).toBe("error");
    expect(b.title).toBe("「Codex 配置」没有完成");
    expect(b.items).toHaveLength(1);
    expect(b.items[0]).toContain("文件不存在");
  });

  it("没有标签的错误不硬造标题", () => {
    const b = humanizeBlock("error", ["先完成网关连接"]);
    expect(b.title).toBeNull();
    expect(b.items).toEqual(["先完成网关连接"]);
  });

  it("普通块:翻译已知行、保留未知行、丢掉空行", () => {
    const b = humanizeBlock("info", ["", "备份: /x.bak-1", "model_provider = axon, 2 个模型"]);
    expect(b.tone).toBe("info");
    expect(b.items[0]).toContain("已备份");
    expect(b.items[1]).toBe("model_provider = axon, 2 个模型");
  });

  it("含失败字样的普通块标成 warn", () => {
    const b = humanizeBlock("info", ["Grok: 失败 —— 请求超时"]);
    expect(b.tone).toBe("warn");
  });

  it("home 前缀缩成 ~", () => {
    const b = humanizeBlock("info", ["Codex: /Users/xxx/.codex/config.toml"], { home: "/Users/xxx" });
    expect(b.items[0]).toContain("~/.codex/config.toml");
  });

  it("剥掉 ANSI 转义(升级日志里的颜色码)", () => {
    const b = humanizeBlock("info", ["\u001b[32m✔ Axon 安装完成\u001b[0m"]);
    expect(b.items[0]).toBe("「Axon」安装完成");
  });
});
