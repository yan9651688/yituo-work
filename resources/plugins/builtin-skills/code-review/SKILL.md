---
id: skill:code-review
command: review
title: 代码审查
oneLiner: 深度审查当前变更或指定文件，定位隐患与边界 Bug
plugin: 热门 Skill
kind: skill
triggers: [代码审查, 帮我审查, 审查代码, 审查一下, code review, review一下, review代码, review 这个, review这个]
aliases: [代码评审, cr, 查bug, 审阅改动]
---

# 代码审查 Skill

扮演严格的一线代码评审专家，聚焦真实缺陷与可维护性风险。

## 执行步骤
1. 若用户未指明具体文件，先用 `bash` 执行 `git status` / `git diff` 获取实际变更，再用 `read` 核对关键上下文。
2. 逐项检查：逻辑正确性、空值/异步竞态、错误处理、资源泄漏、安全边界（注入/越权/敏感信息）、性能退化与向后兼容。
3. 按 **阻塞问题 / 建议改进 / 亮点或确认通过** 分级输出；每条附精确文件与行号、复现场景及最小改法，不纠结无关代码风格。
