# 阶段 3：结构感知解析与三层检索

## 1. 阶段目标

把五类资料转换为带来源定位的 DocumentUnit，建立 Fact、FTS、Vector 混合知识库。

## 2. 功能范围

- Word：章节、段落、列表、表格、表格行。
- Excel 资料：Key-Value、二维表、Merge Range、逻辑区域、常见两级表头。
- PDF：页码、Block、表格和扫描 OCR。
- TXT：段落；图片：OCR 和无文本结果。
- 长 DocumentUnit 的按需语义 Chunk。
- 基础结构化 Fact 抽取。
- Fact → SQLite FTS → Vector Search 检索顺序。
- Hash 命中复用、单文件增量重建。

## 3. 开发顺序

1. 定义 Parser 接口和 DocumentUnit 输出。
2. 先完成 TXT、Word 和普通 Excel。
3. 增加 PDF、图片 OCR、合并单元格和两级表头。
4. 实现 Fact 抽取、FTS 和 Vector。
5. 用 Golden Files 固定解析结果。

## 4. 受控降级

- 复杂 Excel 只覆盖比赛样本中的常见结构。
- OCR 先接一种引擎。
- Vector 先接一种本地索引实现。
- 无文本图片返回 `no_text`，不生成虚假事实。

## 5. 验收

- 五类样本均生成可定位来源。
- 只有长结构单元被二次 Chunk。
- 结构字段优先命中 Fact，复杂描述可回退 FTS/Vector。
- 重复导入不重新解析，修改一份文件不重建全部知识库。
