---
id: pstack:why
command: why
title: 决策溯源
oneLiner: 从提交记录与代码上下文考证设计原因与取舍
plugin: Pstack
kind: command
aliases: [为什么, 历史原因, 设计取舍, rationale]
---

# Why 设计决策溯源（只读）

从历史记录中找答案，不靠臆测编造理由。

## 步骤
1. 使用只读 `bash`（如 `git log -S` / `git blame` / `git show`）与 `read` 查阅目标代码、注释、文档与测试的历史演变。
2. 提取当初引入该设计、阈值或权衡的原始依据与约束条件。
3. 严守证据边界：明确标注哪些结论来自提交记录/文档原话，哪些属于基于代码的推断，以及哪些信息在当前仓库记录里无法考证。
