# 用户扩展

`scaffold_extension` 将一个 Skill 或已启用的 Workflow 绑定到 `/pifv-run-<id>`。`argumentHint` 给出菜单中的参数提示，Skill 还可通过 `script` 指定受控 JSON 脚本。改好后在 pi 运行 `/reload` 即可刷新命令。

受控宿主还自动注册 `/pifv-skill-<id>` 和 `/pifv-workflow-<id>`。Workflow 命令先显示预览，确认后才写出结果。Skill 命令确认后开始预览，可产生后续需要确认的文件计划。

`validate_extension` 和 `list_extensions` 可检查定义和加载错误。宿主只读取通过结构与密钥扫描的 JSON。
