---
name: obsidian-clippings-taxonomy
description: 判定 Obsidian 库 pocast 的 Clippings 抓取笔记应归入哪个体裁目录、检查 frontmatter 是否符合契约、审计目录是否按主题错误分裂。目录=体裁，标签=主题，禁止仅凭"含视频"判定体裁。Use when 需要给 Clippings 笔记定体裁目录、补 type 字段、或核对某目录是否混入异类内容时。
version: 1.0.1
license: MIT
---

# Obsidian Clippings 体裁分类契约

对应契约文档：`Workspace/Documents/Manuals/Obsidian-Clippings-目录与分类契约-v1.md`
作用库：`C:\Users\lenovo\Desktop\pocast\Clippings`（来源 `l2-obsidian`，策略 `index-only`）

本 skill 只做**判定与建议**，不改文件、不建目录、不移动笔记。任何落盘动作交给 PiFileVault 的 fs-guard 事务。

## 何时使用

- 新抓取的笔记要决定放进哪个体裁目录；
- 存量笔记要检查 `type` 是否缺失、是否与所在目录矛盾；
- 怀疑某个体裁目录被主题混淆（例如球赛集锦混进"访谈与演讲"，或视频内容被塞进单一"视频"桶）。

## 核心判据：双轴，不混用

- **目录 = 体裁（genre）**，稳定、少量、几乎不增长；
- **标签 = 主题（topic）**，自由增长，不占目录。

口诀：先问"这是什么体裁的素材"，再问"它讲什么"。体裁进目录，主题进标签。

**明确禁止**：按媒介形态分类。`youtube.com` 不等于"视频类"；播客和球赛集锦都是视频，但分属 `03_访谈与演讲` 与 `04_赛事与集锦`。

## 目录表（D1，编号仅排序）

| 目录 | 体裁 | type |
| :-- | :-- | :-- |
| `00_Index` | 索引/看板 | index |
| `01_文章与博客` | 长文 | article |
| `02_论文与技术文档` | 学术/规格 | paper |
| `03_访谈与演讲` | 对谈/演讲 | talk |
| `04_赛事与集锦` | 体育赛事 | sports |
| `05_教程与课程` | 教学 | course |
| `06_产品与工具` | 产品 | product |
| `07_新闻与评论` | 时效内容 | news |
| `99_待归类` | 兜底 | unsorted |
| `_assets` | 附件 | — |

目录内**不再**按来源/作者/年份建子目录（D2）。目录**按需生长**，不预建空壳（D3）。`Clippings/` 根目录只允许上述条目，不允许散落 `.md`（D4）。

## frontmatter 契约（F1–F8）

- 必填：`title`、`source`、`type`、`created`、`tags`。
- `type` 只能取上表枚举值，与目录一一对应。
- `tags` 至少 1 个主题标签，小写连字符；保留 `clippings` 作为"网页抓取"机器标记。
- `author` 保留 `[[姓名]]` wikilink，不转纯文本。
- `published`（原文发布日）与 `created`（抓取日）都保留，含义不同，不合并。
- `description` 是原摘要，不改写——它是判类证据。
- `category` 不手写，由 `type` 派生。
- 存量笔记只做加法：补 `type`，不动 title 与正文。

## 命名契约（N1–N5）

文件名 = 原标题，剔除 `<>:"/\|?*` 与首尾空格/句点；≤80 字符，超长在词边界截断；重名追加 ` (2)`；文件名不塞日期前缀；**移动不改名**（一个事务只做一件事，回滚才干净）。

## 判类顺序（R1–R4）

1. `source` 域名定平台体裁：`ted.com` → talk；`arxiv.org` → paper；`youtube.com` 必须往下走。
2. `description` / 正文前 500 字关键词：`Full Fight Highlights`、`vs`、`full match` → sports；`In conversation with`、`TED`、`keynote`、`interview` → talk；`tutorial`、`how to`、`getting started` → course。
3. `title` 关键词。
4. 仍不确定 → `99_待归类`，并要求 `review: true`；不要猜。

## 输出格式

单个笔记判定时，输出一个 JSON 对象：

```json
{
  "file": "Clippings/Naoya Inoue (Japan) vs Paul Butler (UK) - Full Fight Highlights.md",
  "targetDir": "04_赛事与集锦",
  "type": "sports",
  "confidence": 0.94,
  "reasons": ["description 含 Full Fight Highlights", "正文为拳击赛事描述", "youtube.com 不足以定体裁，故走 R2"],
  "topicTags": ["boxing", "sports"]
}
```

批量审计时输出表格：路径 / 现目录 / 建议目录 / type 现状 / 是否需补字段 / 冲突原因。

## 安全契约

- 只读判定：不调用任何写、移动、重命名、删除操作。
- 不创建目录；`mkdir` 清单由契约文档给出，由用户执行。
- 不猜测：证据不足一律 `99_待归类` + `review: true`。
- 不修改笔记正文与 `description`。
- 需要落盘时，只能通过 PiFileVault 的 stage/plan → 人工确认 → apply 事务流程，禁止绕过 fs-guard。
