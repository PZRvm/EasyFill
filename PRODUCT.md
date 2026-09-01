# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

Electron 桌面应用（macOS / Windows 安装包），界面采用 Web 技术栈（React + TypeScript），设计语言按 Web 处理。

## Users

高校学生与高校教师两类用户同等重要（已确认：并重，界面与文案保持中性，不偏向任何一方）。

- 高校学生：填写奖学金、创新项目、竞赛、毕业材料等 Excel 表格。典型来源文档为成绩单、简历、获奖清单、证书图片、个人信息表和项目经历材料。
- 高校教师：填写课程信息、期末报告数据、项目申报等 Excel 表格。

## Product Purpose

EasyFill（易填通）是面向高校学生和教师的桌面端智能填表工具。用户创建任务后，选择一张目标 Excel 和多份来源文档，系统把本次任务的完整材料提交给大上下文模型进行联合分析，生成字段级填写建议；用户集中审核风险字段后，系统安全写入新的 Excel 文件并生成校验报告。

成功意味着：用户不需要预先整理资料即可完成一次填表，且每个写入值都有来源可追溯、经人工确认、不破坏原文件。

核心闭环：创建任务 → 选择目标 Excel 与来源文档 → 校验文件和上下文容量 → 模型在同一上下文中直接分析 → 人工处理风险字段 → 审核确认 → 写入新 Excel → 自动校验 → 预览与导出。

## Positioning

"同一个上下文"的直接分析：目标表格与全部来源材料完整进入同一次模型请求，由模型直接联合分析字段、来源、缺失和冲突——不需要先建设知识库、抽取事实或维护检索索引（DocumentUnit / Fact / FTS / 向量 / RAG 均为明确不做的路线）。配套的安全写表机制（Form Schema 单元格白名单 + 永远生成新文件）和字段级来源标注是相邻产品无法照搬的整体承诺。

## Operating Context

- 桌面端本地使用：任务附件、字段结果、产物版本存放在本地（Electron 高权限主进程 + 后续 Flask 后端），无云端账户依赖。
- 使用背景：个人学习项目（已确认）。校级 API 只是远期可能性，不作为承诺写入任何面向用户的文案。
- AI 服务通过可替换 Provider 接入：MVP 阶段为 Mock / 百炼 Provider，可切换。
- 产品界面语言为中文。

## Capabilities and Constraints

已确认的能力范围（MVP 基线，PRD 3.0）：

- 来源文档：PDF、Word、Excel、TXT 和图片。
- 目标表格：一次只处理一张 `.xlsx`。
- 默认处理方式：全部已选材料完整进入同一模型上下文。
- 超限策略：分析前校验整个任务上下文是否可一次容纳；超限时阻止分析并提示调整材料或更换 Provider，不自动截断、摘要或回写检索。
- 字段结果区分状态：有来源 / 推断 / 缺失 / 冲突，附来源引用和说明。
- 任务历史可追溯输入文件、模型结果、用户修改和输出文件，但不形成跨任务知识库。
- 技术底座：Electron 三进程（main / preload / renderer），contextIsolation 与 sandbox 开启，Renderer 仅通过 Preload 白名单 IPC 获得能力；后端为 Flask 分层结构。

明确范围外：目标 DOCX/PDF、多目标表并行、跨任务个人知识库、无人工审核的自动提交。

## Brand Commitments

- 产品名称：易填通（英文 EasyFill）。软件显示名称以 `frontend/src/main/app-brand.ts` 的 `APPLICATION_NAME` 为唯一来源。
- 应用图标：`frontend/resources/icon.png`，原生窗口、Dock 和打包配置共用同一来源。

## Evidence on Hand

- 产品事实以仓库文档为准：`docs/PRD.md`（PRD 3.0，2026-08-31 范围基准）、`docs/MVP功能清单.md`、`docs/spec-design-easyfill-mvp.md`、`docs/architecture/` 三份骨架文档。
- 无真实样例材料（已确认）：目前没有可用于开发、测试和演示的真实目标表格或来源文档。任何界面示意、测试数据必须使用明确标注的虚构数据，不得伪装成真实成绩单、证书或个人信息。

## Product Principles

1. 一个任务一份数据：材料只在本次任务内使用，不建设跨任务知识库，不回写事实。
2. 完整上下文优先：全部材料完整进入同一上下文；超限宁可阻止任务，也不静默截断、抽样或摘要。
3. 人在写入之前：风险字段必须经人工审核确认，系统不自动提交。
4. 永不覆盖原件：只向 Form Schema 白名单单元格写值，始终生成新文件。
5. 过程透明：用户始终知道本次发送了哪些文件、使用了哪个模型、每个值来自哪份材料。

## Accessibility & Inclusion

正文与背景对比度至少达到 WCAG AA；禁用状态不得只降低透明度（避免文字对比度过低）。约定见 `frontend/docs/style-guide.md`。
