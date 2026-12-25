# 品牌 / 部署值注入

原则:**源码与公开产物里永远不出现私有域名、内部文档链接、内部机器名。**
内部分发需要这些值时,在**构建期**注入,而不是写死进仓库。

## 1. 唯一的注入点

`src/core/brand.ts` —— 所有部署相关常量都在这里,默认全部为空:

```ts
export const BRAND: Brand = {
  mcpDocUrl: pick(import.meta.env.VITE_AXON_MCP_DOC_URL),
  portalUrl: pick(import.meta.env.VITE_AXON_PORTAL_URL),
  gatewayUrl: pick(import.meta.env.VITE_AXON_GATEWAY_URL),
};
```

空值必须让调用方退化成「没有这个功能」,不能报错。例如 `mcpDocUrl` 为空时,
MCP 卡片上的「接口文档」按钮**整条不渲染**——公开构建就是这样。

## 2. 当前可注入项

| 环境变量 | 作用 | 为空时 |
|---|---|---|
| `VITE_AXON_MCP_DOC_URL` | MCP 卡片「接口文档」按钮打开的 URL | 按钮不渲染 |
| `VITE_AXON_PORTAL_URL` | 「AI 应用门户」地址(飞书扫码取 API Key、读模型价格) | 门户地址输入框留空(由用户手填);不预填 |
| `VITE_AXON_GATEWAY_URL` | 网关 Base URL(填门户 Key 后顺手补全 Base URL、作输入框 placeholder) | 用通用占位文案 |

> 注意:`VITE_` 前缀是 Vite 的硬性要求——只有这个前缀的变量才会被注入前端 bundle。

## 3. 内部构建

```bash
# 一次性:变量直接传给 Vite(进程环境优先级高于 .env 文件)
VITE_AXON_MCP_DOC_URL='https://<内部文档地址>' npm run tauri build --bundles app
```

重复构建时用 Vite 的 mode 文件更省事——建 `.env.internal`(已在 `.gitignore` 中):

```
VITE_AXON_MCP_DOC_URL=https://<内部文档地址>
```

然后:

```bash
npm run tauri build --bundles app --config '{}'   # 仍走默认 build
# 或先单独构建前端再打包
npx vite build --mode internal && npx tauri build --bundles app
```

## 4. 公开构建(默认)

什么都不用做。不设 `VITE_AXON_*` 就是公开构建,`BRAND` 全为空,
`.github/workflows/release.yml` 里有守卫:**检测到任何 `VITE_AXON_*` 直接 fail**,
防止内部构建误发到公开 Release。

手工自检:

```bash
npm run build
grep -rEi '<你们关心的域名关键字>' dist/ && echo '泄漏了' || echo '干净'
```

## 5. 什么不该走注入

- **密钥 / token**:`VITE_` 变量会被打进 JS bundle,任何人解包即可读取。凭据一律
  运行时由用户输入或走各自的凭据文件,绝不注入。
- **测试夹具里的域名**:直接换成 `gw.example` 之类,不需要注入——测试不跑在真实网关上。
- **代码注释里的公司名/机器名**:直接中性化。注入机制不是用来藏这些东西的。

## 6. 扩展一个新字段

1. `src/core/brand.ts` 的 `Brand` 加字段,用 `pick(import.meta.env.VITE_AXON_XXX)` 读取;
2. 调用方判空后退化(隐藏入口 / 用公共默认值);
3. 本文件第 2 节表格加一行;
4. 公开构建不受影响;内部构建按第 3 节注入。
