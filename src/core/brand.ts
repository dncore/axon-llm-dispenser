// 部署相关可选值。
//
// 开源构建一律为空:源码与公开产物中不出现任何私有域名/内部文档链接。
// 内部分发时由构建期环境变量注入,见 docs/BRANDING.md。
// 空值必须让调用方退回到「没有这个功能」而不是报错,否则公开构建会坏。

export type Brand = {
  /** MCP 卡片「接口文档」按钮的 URL;为空则整条按钮不渲染。 */
  mcpDocUrl: string;
};

const pick = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export const BRAND: Brand = {
  mcpDocUrl: pick(import.meta.env.VITE_AXON_MCP_DOC_URL),
};
