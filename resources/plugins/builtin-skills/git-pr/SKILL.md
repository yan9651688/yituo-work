---
id: skill:git-pr
command: commit
title: 提交与 PR 摘要
oneLiner: 基于真实 git diff 生成规范提交信息与 PR 说明
plugin: 热门 Skill
kind: skill
triggers: [写commit, 写 commit, PR说明, PR 摘要, 提交说明, 总结改动, 生成commit]
aliases: [git提交, pr描述, 变更摘要, changelog]
---

# 提交与 PR 摘要 Skill

基于真实代码变更提炼精炼、准确的提交信息与审阅摘要。

## 执行步骤
1. 使用 `bash` 运行 `git status`、`git diff --staged`（若为空则看 `git diff`）和近期 `git log -n 5`，对齐仓库提交风格。
2. 输出：
   - 一行符合 Conventional Commits 风格的标题（简明准确）；
   - 3–5 条按影响模块分组的关键变更要点；
   - 实际验证状态（已跑测试或待验证项）。
3. 严禁编造未出现的改动，除非用户明确要求，否则不要擅自执行 `git push`。
