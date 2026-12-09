# L2 自定义 Adapter

用 `inspect_source_dir` 采样目录，再用 `scaffold_adapter` 保存一份 JSON 定义。定义可以指定资产、缓存和保护目录，声明缓存或保护文件后缀，并从相对路径提取项目名称和日期。应用数据库和临时文件受宿主保护。

`propose_source` 读取定义并将快照写入 `sources.proposed.yaml`。用 `test_source_proposal` 查看分类和入队预览。确认 `promote_source` 后，宿主将同一份快照原子合入 `sources.yaml`，运行中的 watcher 会刷新挂载。修改定义后重新提案、试扫和晋升。

自定义 Adapter 支持 `index-only` 和 `copy`。JSON 只描述分类和上下文，宿主负责扫描和解释，所有实际文件变更沿用 fs-guard。
