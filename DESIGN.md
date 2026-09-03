---
name: 易填通 EasyFill
description: 面向高校学生和教师的桌面端智能填表工具——把目标表格和来源材料放进同一个模型上下文
colors:
  academic-deep-blue: "#0052CC"
  academic-blue-hover: "#0747A6"
  academic-blue-pressed: "#053F91"
  sky-blue: "#4C9AFF"
  terracotta: "#A33500"
  ink-navy: "#172B4D"
  slate-text: "#5E6C84"
  mist-disabled: "#97A0AF"
  canvas-gray: "#EBECF0"
  neutral-surface: "#F4F5F7"
  raised-white: "#FFFFFF"
  border-steel: "#C1C7D0"
  border-mist: "#DFE1E6"
  danger-red: "#BF2600"
  success-green: "#1F845A"
  processing-teal: "#007D95"
  blue-subtle: "#E9F2FF"
  sky-subtle: "#DEEBFF"
  terracotta-subtle: "#FFF0E5"
  danger-subtle: "#FFEBE6"
  success-subtle: "#DCFFF1"
  teal-subtle: "#E6FCFF"
  overlay-ink: "rgba(9, 30, 66, 0.54)"
typography:
  headline:
    fontFamily: "'HarmonyOS Sans SC', 'MiSans', 'PingFang SC', 'Microsoft YaHei', sans-serif"
    fontSize: "28px"
    fontWeight: 700
    lineHeight: 1.35
  title:
    fontFamily: "'HarmonyOS Sans SC', 'MiSans', 'PingFang SC', 'Microsoft YaHei', sans-serif"
    fontSize: "20px"
    fontWeight: 600
    lineHeight: 1.35
  body:
    fontFamily: "'HarmonyOS Sans SC', 'MiSans', 'PingFang SC', 'Microsoft YaHei', sans-serif"
    fontSize: "16px"
    fontWeight: 400
    lineHeight: 1.6
  label:
    fontFamily: "'HarmonyOS Sans SC', 'MiSans', 'PingFang SC', 'Microsoft YaHei', sans-serif"
    fontSize: "14px"
    fontWeight: 600
    lineHeight: 1.35
  caption:
    fontFamily: "'HarmonyOS Sans SC', 'MiSans', 'PingFang SC', 'Microsoft YaHei', sans-serif"
    fontSize: "12px"
    fontWeight: 600
    lineHeight: 1.35
rounded:
  sm: "4px"
  md: "8px"
  lg: "12px"
  xl: "16px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "24px"
  xxl: "32px"
  xxxl: "48px"
components:
  button-primary:
    backgroundColor: "{colors.academic-deep-blue}"
    textColor: "{colors.raised-white}"
    rounded: "{rounded.sm}"
    height: "36px"
    padding: "0 16px"
  button-primary-hover:
    backgroundColor: "{colors.academic-blue-hover}"
  button-secondary:
    backgroundColor: "{colors.neutral-surface}"
    textColor: "{colors.ink-navy}"
    rounded: "{rounded.sm}"
    height: "36px"
    padding: "0 16px"
  button-secondary-hover:
    backgroundColor: "{colors.sky-subtle}"
  button-outlined:
    backgroundColor: "{colors.raised-white}"
    textColor: "{colors.ink-navy}"
    rounded: "{rounded.sm}"
    height: "36px"
    padding: "0 16px"
  button-tertiary:
    backgroundColor: "{colors.terracotta}"
    textColor: "{colors.raised-white}"
    rounded: "{rounded.sm}"
    height: "36px"
    padding: "0 16px"
  button-danger:
    backgroundColor: "{colors.danger-red}"
    textColor: "{colors.raised-white}"
    rounded: "{rounded.sm}"
    height: "36px"
    padding: "0 16px"
  input-text:
    backgroundColor: "{colors.raised-white}"
    textColor: "{colors.ink-navy}"
    rounded: "{rounded.sm}"
    height: "40px"
    padding: "0 12px"
  badge-confirmed:
    backgroundColor: "{colors.blue-subtle}"
    textColor: "{colors.academic-deep-blue}"
    rounded: "{rounded.sm}"
    height: "26px"
    padding: "0 8px"
  badge-inferred:
    backgroundColor: "{colors.terracotta-subtle}"
    textColor: "{colors.terracotta}"
    rounded: "{rounded.sm}"
    height: "26px"
    padding: "0 8px"
  badge-conflict:
    backgroundColor: "{colors.danger-subtle}"
    textColor: "{colors.danger-red}"
    rounded: "{rounded.sm}"
    height: "26px"
    padding: "0 8px"
  badge-missing:
    backgroundColor: "{colors.neutral-surface}"
    textColor: "{colors.slate-text}"
    rounded: "{rounded.sm}"
    height: "26px"
    padding: "0 8px"
  service-pill-healthy:
    backgroundColor: "{colors.success-subtle}"
    textColor: "{colors.success-green}"
    rounded: "{rounded.sm}"
    height: "36px"
    padding: "0 12px"
  service-pill-degraded:
    backgroundColor: "{colors.terracotta-subtle}"
    textColor: "{colors.terracotta}"
    rounded: "{rounded.sm}"
    height: "36px"
    padding: "0 12px"
  service-pill-unavailable:
    backgroundColor: "{colors.danger-subtle}"
    textColor: "{colors.danger-red}"
    rounded: "{rounded.sm}"
    height: "36px"
    padding: "0 12px"
---

# Design System: 易填通 EasyFill

## Overview

**Creative North Star: "高校行政书桌"**

易填通的界面像一张收拾得井井有条的学院办公桌：浅灰桌面（canvas）上摆着白色纸张（raised surface），每一份表格、每一个字段状态都有固定的位置和固定的颜色。设计不追求视觉刺激，而追求"办事窗口"式的秩序感——用户在填表和审核时需要的是确定性与效率，界面应当像一位可靠的行政助手，把复杂的多文档分析结果以清楚、不可误读的方式摆到桌面上。

系统整体轻快亲和：主色学术深蓝沉稳但不高冷，大面积浅色调让长表格审核不显沉重；交互反馈（悬停变色、按下下沉 1px、焦点环）克制而明确。密度是紧凑的桌面工具密度——最小窗口 900×670、按钮 36px、输入框 40px，一切为键盘和鼠标高效操作服务。中文是第一公民：全部文字使用同一套中文无衬线字体栈，字号层级靠 12/14/16/20/28 的明确阶梯表达。

**Key Characteristics:**

- 桌面优先的工具密度（最小 900×670，无移动端断点）
- 平面 + 色调分层为主，阴影只属于浮层
- 字段状态语义四色系统（确认/推断/冲突/缺失），图标与文字双通道呈现
- 单一中文无衬线字体栈，五级字号阶梯
- 品牌蓝克制使用：主操作与确认状态之外不多出现

## Colors

调色板是一套冷静的学术工作色：以学术深蓝为主轴，暖色（陶土橙、警示红）只表达业务语义，不承担装饰。

### Primary

- **学术深蓝 Academic Deep Blue**（#0052CC）：主操作按钮、链接、选中态和"已确认"字段状态。整个界面最重的颜色，只在需要用户决断的位置出现。
- **深蓝悬停**（#0747A6）：主按钮 hover 专用。token 源另预留了更深的按下蓝（#053F91），当前没有任何控件使用——按钮按下只下沉 1px、不变色；启用它必须整个主按钮族一起引入。

### Secondary

- **天际蓝 Sky Blue**（#4C9AFF）：token 源中预留的品牌辅助蓝，当前界面没有直接使用它的表面；实际承担"第二蓝"角色的是其浅族浅蓝底（#DEEBFF）——次级按钮悬停底与 3px 焦点环底色。

### Tertiary

- **陶土橙 Terracotta**（#A33500）：第三强调色，专属"AI 推断"字段状态与其浅底（#FFF0E5）；服务"受限/正在检查"、登录页提示条与全局警示条也用此族（浅底同为 #FFF0E5）。暖色在这里是信号，不是装饰。

### Neutral

- **墨蓝黑 Ink Navy**（#172B4D）：正文主色、反白底色与登录页叙事栏底色。接近黑但带蓝调，与品牌蓝同族。
- **青灰 Slate**（#5E6C84）：次级文字、"信息缺失"状态。
- **雾灰 Mist**（#97A0AF）：禁用文字。
- **画布灰 Canvas Gray**（#EBECF0）：窗口级底色，全局最底层。
- **中性面 Neutral Surface**（#F4F5F7）：区块底色、次级按钮底、容量栏与 sticky 操作簇底。
- **纸面白 Raised White**（#FFFFFF）：卡片、侧边栏、输入框等"纸面"元素。
- **钢线边框 Border Steel**（#C1C7D0）/ **薄雾边框 Border Mist**（#DFE1E6）：输入框描边与区块分隔线；薄雾灰也是容量进度条的轨道色。

### 语义状态色

- **警示红 Danger Red**（#BF2600，浅底 #FFEBE6）：错误与"存在冲突"字段；容量超限、文件读取失败与服务"不可用"共用此族。
- **确认绿 Success Green**（#1F845A，浅底 #DCFFF1）：文件解析成功、容量可用、服务"可用"等正向状态。
- **处理青 Processing Teal**（#007D95，浅底 #E6FCFF）：读取中、容量检查中、分析进行中等过程状态。
- **遮罩 Overlay Ink**（rgba(9, 30, 66, 0.54)）：对话框/抽屉的模态遮罩。

### Named Rules

**The Quiet Desk Rule.** 学术深蓝在任一屏幕上的覆盖不超过约 10%。它的稀有就是它的权威——主操作与确认语义之外，不允许再出现。

**The Two-Channel Status Rule.** 任何状态色必须同时携带图标和中文文字（如 CircleCheck 已确认 / Sparkles AI 推断 / CircleAlert 存在冲突 / CircleDashed 信息缺失）。永远不许只靠颜色传达风险。

**The Single Source Rule.** 一切色值唯一来源于 `frontend/src/renderer/src/styles/tokens.ts`，组件不得另写十六进制。语义经由 theme（`field.confirmed`、`fileStatus.parsed`）引用，同一颜色不得跨语义复用。

## Typography

**Display/Body/Label Font:** 'HarmonyOS Sans SC', 'MiSans', 'PingFang SC', 'Microsoft YaHei', sans-serif（全角色同一字体栈，无第二字体）

**Character:** 单一中文无衬线字体栈贯穿全部层级，靠字号与字重而非换字体表达层次——像公务表格一样统一、无歧义。数字出现在预算、指标、进度和时间里时一律等宽（tabular-nums），刷新不跳动。

### Hierarchy

- **Headline**（700，28px，1.35）：页面主标题，每屏至多一个。
- **Title**（600，20px，1.35）：区块标题、对话框标题。
- **Body**（400，16px，1.6）：正文与表格内容，阅读行高 1.6；说明性长文控制在 70ch 左右。
- **Label**（600，14px，1.35）：按钮文字、表单标签、字段名——界面上最高频的一级。
- **Caption**（600，12px，1.35）：状态徽章、辅助说明、服务状态文字。

### Named Rules

**The One Family Rule.** 全部中文使用同一无衬线字体栈，禁止标题回退宋体或任何衬线体；层级只由 12/14/16/20/28 字号与 400/600/700 字重表达。

## Layout

应用外壳是"侧栏 + 工作区"双栏网格：左侧 224px 固定导航栏（纸面白底、右侧 1px 薄雾分隔线），右侧工作区自成纵列——68px 固定顶栏（双服务状态胶囊 + 用户信息）、可选的全宽警示提示条、以及唯一可滚动的 main 内容区（内边距上下 24px / 左右 32px，中性面底色）。外壳锁定视口高度（100vh、overflow hidden），页面滚动只发生在 main 内部，窗口本身永远不出现滚动条；main 自身的滚动条走 thin 主题（scrollbar-color：钢线 #C1C7D0 滑块 / 中性面 #F4F5F7 轨道，scrollbar-gutter: stable），系统默认的粗灰滚动条不进入视觉世界。

新建任务页确立了"工作台"范式：内容最大宽度 1080px 居中；工作台是一张 8px 圆角、1px 薄雾描边的纸面白大容器。顶部 topline 左侧是"返回任务列表 + 页标题"纵向组，右侧是草稿状态 chip；容器底部桌脚（1px 薄雾顶线、中性面底）常驻 Mock 边界说明。内部再分"五步收集列（自适应宽）+ 容量栏（不窄于 248px 的 0.62fr）"两栏。左列把配置收集排成有真实次序的五步——任务类型 → 任务名称 → 目标工作簿（仅填表任务渲染）→ 来源材料 → 任务提示词——每步一枚 20px 序号方块（1px 薄雾描边、4px 圆角、等宽数字），步骤间以 1px 薄雾线分隔、线上下方各留 16px 呼吸位；任务类型是通栏两列的分段单选组（选中项浅蓝底 #E9F2FF + 学术深蓝字，与导航选中语言一致；草稿锁定后保留浅蓝底、字转青灰），任务名称输入收窄到 480px 以匹配短文本密度。容量栏是整页的门禁中枢：顶部是准备块（通栏次级"准备文件并检查容量"按钮 + 居中门禁文字、1px 薄雾底线），上半部放容量徽章、分段进度条和预算清单，底部是吸附滚动视口的主操作簇（sticky 吸底 + 负外边距展开到列边缘；列内上下分布负责锚定列底），保证 900px × 670px 矮窗下"开始完整分析"始终可达。

结果页是"主内容 + 侧栏"的读报式两栏（1.55fr 与不窄于 270px 的 0.7fr），内容宽度不足 1080px 时收成单栏，四指标卡同步从四列转两列。登录与注册页是应用外壳之外的整页形态：全屏双栏——墨蓝黑叙事栏（左）+ 居中 460px 白色表单卡（右，1px 薄雾描边、浮层阴影）。间距节奏完全由 spacing 阶梯控制（4/8/12/16/24/32/48px），页面区块间常用 16–24px。桌面优先：最小窗口 900×670，无移动端断点、无响应式降级——这是 Electron 桌面应用，不为手机设计。

资料库两页延续同一空间语法。列表页是"窄条工具栏 + 卡片网格"：筛选工具栏是一张 8px 圆角、1px 薄雾描边的纸面白窄条（内嵌 40px 搜索框与标签下拉），其下资料卡片网格 repeat(auto-fill, minmax(300px, 1fr))、卡片间 16px 间隙——1440px 宽窗呈三列、900px 最小窗收单列，列数完全由网格自适应，不依赖媒体查询。任务列表与资料库列表在列表尾部接同一共享分页栏：以一个 16px 间距单元紧随其后，形态与筛选工具栏同构（白底窄条 + 1px 薄雾描边 + 8px 圆角），是列表的尾部延伸而非独立主视觉；结果集为空时不渲染。条目编辑页内容最大宽度 980px 居中，"元数据表单主栏（minmax(0, 1.4fr)）+ 只读文件信息副栏（不窄于 280px 的 0.75fr）"双栏，内容宽度不足 980px 时收成单栏。

单行纪律贯穿桌面密度：按钮与服务胶囊一律不折行（nowrap），胶囊与文件名超长用省略号截断（服务名 18ch 上限），列间分隔用 1px 薄雾竖线而非留白堆叠。

## Elevation & Depth

深度几乎完全由色调分层表达：画布灰（#EBECF0）→ 中性面（#F4F5F7）→ 纸面白（#FFFFFF），三层灰度即三层高度。静止的卡片和区块不加投影；吸附视口底部的 sticky 主操作簇同样只用中性面底色加 1px 顶部分隔线，不加投影。

### Shadow Vocabulary

- **浮层阴影 raised**（`0 8px 24px rgba(9, 30, 66, 0.16)`）：对话框、抽屉、应用级错误兜底卡与登录/注册表单卡等真正脱离桌面的浮层专用。
- **焦点环 focus**（`0 0 0 3px #DEEBFF`）：键盘焦点（:focus-visible）专用，配合描边转品牌蓝。

### Named Rules

**The Flat-By-Default Rule.** 静止表面一律平面。阴影是"离开桌面"的信号，只授予浮层；焦点环是键盘导航的回应，不用于悬停装饰。

## Shapes

形式语言是小圆角的"办公用品"几何：默认圆角 4px（按钮、输入框、徽章、服务胶囊），区块面板与工作台容器 8px，结果页指标卡与大面板 12px，最大 16px 封顶；分析进度的 36px 步骤标记以最大圆角（16px）呈现为近乎正圆的形，是系统内唯一的近圆形态。没有异形、没有切割。1px 描边（钢线 #C1C7D0 / 薄雾 #DFE1E6）承担大部分结构与分隔，圆角只软化边角，不制造有机感。

带内部 sticky 子元素的圆角容器用裁切路径裁圆角（clip-path: inset(0 round 8px)）而非 overflow hidden——后者会切断吸附元素的滚动链。

## Components

### Buttons

- **Shape:** 轻圆角（4px），高度 36px，水平内边距 16px，字级 Label（14px/600），文字与图标单行不折行
- **Primary:** 学术深蓝底 + 白字；hover 深一档（#0747A6），按下下沉 1px（translateY(1px)）不变色
- **Secondary:** 中性灰底（#F4F5F7）+ 墨蓝黑字；hover 转浅蓝底（#DEEBFF）
- **Outlined:** 纸面白底 + 钢线描边 + 墨蓝黑字；hover 描边转品牌蓝
- **Tertiary:** 陶土橙底 + 白字（Button 内置变体，当前界面尚无使用它的表面）
- **Danger:** 警示红底 + 白字（Button 内置变体，当前界面尚无使用它的表面）
- **Focus:** 3px 浅蓝焦点环；禁用态保持底色变化而非仅降透明度，文字转雾灰；加载态以内联 spinner 替换前导图标并切换为加载文案

### Chips（StatusBadge 字段状态徽章——签名组件）

- **Style:** 26px 高胶囊式标签，浅色底 + 同族深色字 + 14px lucide 图标 + 中文文字
- **四状态:** 已确认（学术深蓝/浅蓝底，CircleCheck）、AI 推断（陶土橙/浅橙底，Sparkles）、存在冲突（警示红/浅红底，CircleAlert）、信息缺失（青灰/中性灰底，CircleDashed）
- **State:** 图标 + 文字 + 颜色三通道同时呈现，颜色永不单独表意

### Cards / Containers

- **Corner Style:** 小件 4px；区块面板 8px；结果页指标卡与大型报告面板 12px
- **Background:** 纸面白（#FFFFFF）叠于中性面或画布灰之上；容量栏、侧栏状态卡与 sticky 操作簇用中性面底
- **Shadow Strategy:** 无投影（见 Elevation）；靠三层灰度分层
- **Border:** 可选 1px 薄雾边框（#DFE1E6）；文件行 1px 薄雾描边、悬停转钢线
- **Internal Padding:** 16px（lg）起步，面板常用 24px（xl），页面区块间 16–24px

### Inputs / Fields（TextField / SelectField）

- **Style:** 1px 钢线描边、纸面白底、4px 圆角、40px 高、12px 水平内边距；标签在上方（14px/600 墨蓝黑），必填星号用警示红
- **Focus:** 描边转品牌蓝 + 3px 浅蓝焦点环
- **Error:** 错误文案警示红置于字段下方；禁用态文字转雾灰、底转中性面

### Navigation（AppShell 侧边栏与顶栏）

- **侧栏:** 224px 固定宽、纸面白底、右侧 1px 薄雾分隔线；品牌区（28px 方标 + 深蓝名称）在上，业务入口三项——填表任务 / 资料库 / 系统设置（PRD 3.1 追加资料库归档入口，居中位、LibraryBig 图标），各带 20px lucide 图标；侧栏底部常驻"任务数据边界"状态卡（1px 薄雾描边、中性面底）
- **导航项:** 48px 高、8px 圆角、16px/600 字级；选中项浅蓝底（#E9F2FF）+ 学术深蓝字，悬停中性面底 + 墨蓝黑字（选中项悬停只加深底色到 #DEEBFF），按下下沉 1px
- **顶栏服务胶囊:** 68px 顶栏内容纳双服务状态胶囊——"任务存储"与当前 Provider。胶囊 36px 高、1px 薄雾描边、4px 圆角，图标 + 服务名 + 状态图标 + 中文状态文字四段横排（可用 = 确认绿族；受限与正在检查 = 陶土橙族；不可用 = 警示红族），服务名固定学术深蓝、超长 18ch 省略
- **Mobile treatment:** 无——桌面专用

### 容量门禁族（task-create 签名组件族）

任务创建页右栏是"门禁中枢"，把容量校验的全部证据放进一栏：

- **BudgetStatus 四态徽章:** 正在检查容量（处理青 + 旋转图标）/ 容量可用（确认绿）/ 容量已超限（警示红）/ 容量尚未确认（中性灰）。26px 胶囊式标签、12px/600、图标 14px、不折行。
- **准备块（容量栏顶）:** 通栏次级"准备文件并检查容量"按钮（有失败文件时文案切为"重新准备并检查容量"）+ 居中门禁文字（"N 份文件已全部准备完成 / 文件集合改变后必须重新准备并检查容量"），以 1px 薄雾底线与容量证据区分——先动作、后证据。
- **分段容量进度条:** 10px 高薄雾灰轨道 + 三段宽度百分比拼条（段间 2px 缝）——预计输入（品牌蓝实色）、输出预留（品牌蓝 55% 透明度）、安全余量（品牌蓝 25% 透明度），同一品牌蓝的透明度阶梯；契约保证三段之和恒等于预计总量，超限时输入与输出两段（真实用量）转警示红、安全余量保持浅色。不用原生 meter，携带 progressbar 角色与 aria 数值。
- **预算清单:** 描述列表五项（Provider 上限 / 预计输入 / 输出预留 / 安全余量 / 预计总量），标签青灰 12px、数值墨蓝黑 14px/600 等宽数字，行间 1px 薄雾分隔；三个构成项标签前带 8px 圆点，颜色与进度条三段同色同序（实色 / 55% / 25%），条 ↔ 表互为图例，两个汇总行不带点。
- **sticky 主操作簇:** 容量栏底部吸附滚动视口（sticky bottom:0——main 在小窗变体下 padding-bottom 为 0，负偏移会把提示行悬出视口被裁切；负外边距仍负责左右与列底出血、滚到底时与桌脚边缘贴合、1px 顶部分隔线、中性面底），容纳隐私确认复选框（18px、强调色品牌蓝、整卡可点击）、通栏"开始完整分析"主按钮和门禁提示行；列内上下分布负责锚定列底，矮窗（900×670）下主操作始终可达。
- **阻断清单:** 超限原因以浅红底圆角列表呈现，警示红文字，左侧留项目符号缩进（32px）。

### 分析进度面板（固定六步序列）

进度页把直接上下文分析呈现为固定六步：文件准备 → 容量复核 → 整批提交 → 直接模型分析 → 结构化输出校验 → 等待人工处理。顶部为任务进度百分比（深蓝 20px/700 等宽）+ 8px 自绘进度条（中性面轨道、品牌蓝 scaleX 变换填充、只过渡 transform 以避免布局抖动）；每步一枚 36px 大圆角标记（16px，近乎正圆）——已完成（确认绿底绿描边 + 对勾）、进行中（处理青底青描边 + 旋转图标）、失败（浅红底红描边 + 叉）、未开始（纸面白底钢线描边 + 空心圆）——标记之间以 1px 薄雾竖线相连。面板只消费权威任务快照，不自行推进步骤。

### 结果页读报模式（task-result 组件族）

- **四指标卡:** 填写完成率 / 来源覆盖率 / 已确认字段 / AI 推断 / 缺失，四列排布（内容不足 1080px 时转两列）；卡片 12px 圆角、1px 薄雾描边、纸面白底，40px 浅蓝图标砖 + 20px/700 等宽数值 + 12px 青灰标签。
- **产物版本单选列表（ExportPanel）:** 以单选组呈现各结果版本，卡片 8px 圆角；选中 = 品牌蓝描边 + 浅蓝底，悬停中性面底，键盘焦点走 3px 焦点环；导出按所选产物 ID 进行，原始模板永远保留。
- **双 Tab 结果预览:** 字段明细与 Excel 预览两个页签（选中浅蓝底 + 深蓝字、4px 圆角、透明底为默认态）；字段行带位置、最终值、StatusBadge 与可展开的候选/来源/修改审计；Excel 预览用 1px 钢线网格表，状态列复用 StatusBadge。
- **操作历史面板:** 网格化动作清单（自动填充、最小 260px 一格），条目 1px 薄雾顶线，时间戳等宽数字。

### 资料库组件族（library / library-entry 签名组件族）

资料库两页把"本地资料副本"整理成桌面档案：列表页是密集卡片网格 + 窄条筛选工具栏，编辑页是"可编辑元数据 + 只读系统记录"双卡。全部样式值复用既有 token，不引入新色、新圆角或新阴影。

- **筛选工具栏:** 纸面白窄条（8px 圆角、1px 薄雾描边、内边距 8px 16px）。左端内嵌 40px 搜索框（前导 16px Search 图标、钢线描边、焦点走"描边转品牌蓝 + 3px 焦点环"既有输入框规范）与 40px 标签下拉（自绘 16px ChevronDown 替代原生箭头），有筛选时追加"清除筛选"次按钮；右端"当前 N / 共 M 份"计数，青灰 12px 等宽数字。
- **资料卡片:** 纸面白卡——8px 圆角、1px 薄雾描边、16px 内边距、无投影也无悬停反馈（静止平面）。头部 36px 浅蓝图标砖（4px 圆角、1px 薄雾描边、浅蓝底 #E9F2FF + 品牌蓝 18px 图标），按扩展名映射 FileSpreadsheet / FileImage / FileText / File；名称（14px/600）与文件名（青灰 12px）均单行省略号。标签为中性灰 chip（22px 高、中性面底 + 青灰字、4px 圆角、超长省略）——标签是分类信息而非状态，不占用状态四色语义。三行微标签 dl（类型 / 大小 / 上传）替代共享表头：标签列固定 40px，数值 12px 等宽数字、单行省略。操作区锚定卡片底部（margin-top: auto）：1px 薄雾顶线之上右对齐"编辑（PencilLine，outlined）/ 删除（Trash2，danger 警示红底白字）"双按钮（图标 15px）——删除属破坏性操作使用语义红，编辑保持描边中性，保证同排卡片动作对齐。
- **加载骨架屏:** 与网格同构的 4 张 208px 高占位卡（1px 薄雾描边、中性面底），1.2s ease-in-out 脉冲（透明度 0.48 ↔ 1 往复）；prefers-reduced-motion 下停用动画，仅保留静态占位与屏幕阅读器"正在读取资料列表"标签。
- **上传反馈面板:** 纸面白卡内两行状态行，每行"图标 + 中文 + 颜色"三通道——新增行走确认绿族（16px CircleCheck，"演示上传完成：新增 N 份资料（…）"），重复行走陶土橙族（16px CopyX，"M 份内容重复，已跳过：…（本地已有相同内容，未重复保存）"），14px/600；行下方附青灰 12px Mock 边界说明，右侧 28px 方形关闭按钮（1px 薄雾描边，hover 转钢线描边 + 墨蓝黑字，focus-visible 走 3px 焦点环）。
- **元数据表单卡:** 头部为标题（16px）+ 青灰说明 + 20px 品牌蓝 PenLine 图标，1px 薄雾底部分隔线。名称复用 TextField（必填、maxLength 80），描述为可纵向缩放 textarea（min-height 96px、maxLength 500、焦点环同输入框规范）；保存成功反馈是 CircleCheck + "修改已保存"（确认绿 14px），与主按钮同行右对齐，位于 1px 薄雾顶线之上。
- **标签编辑器:** chip 即移除按钮——26px 高、中性面底 + 1px 薄雾描边 + 内嵌 12px X 图标；hover 描边转钢线、底转画布灰，focus-visible 走 3px 焦点环。输入行 = 40px 输入框 + "添加"次按钮；回车只提交标签（preventDefault 阻断表单隐式提交）。非法输入按共享 libraryTagSchema 给中文行内警示红提示（role="alert"），覆盖空格、控制字符、超长（最长 24 字符）、查重与数量上限（最多 20 个）；标题行右侧"N/20"计数用等宽数字。
- **只读文件信息卡:** 行式系统记录 dl——文件名 / 类型 / 大小 / 内容校验值 / 上传时间 / 最近更新六行，标签青灰 12px、数值墨蓝黑 14px/600（overflow-wrap: anywhere），行间 1px 薄雾分隔；大小与时间为等宽数字，内容校验值用 monospace 呈现原始 Hash 字面值。头部标注"系统记录，不可修改"（20px FileText 青灰图标），底部 1px 薄雾顶线 + 通栏 outlined"删除此条目（danger）"按钮。
- **删除确认对话框:** 复用 Dialog + danger 按钮的确认流程，文案固定口径"删除后本地副本将一并清理，且不影响任何任务文件"。

### 分页栏（Pagination，列表共享组件）

任务列表与资料库列表共用的纯受控分页栏：与筛选工具栏同形态同节奏的白底窄条（8px 圆角、1px 薄雾描边、内边距 8px 16px，叠加 36px 翻页按钮整条约 52px 高），以一个 spacing 单元（16px）紧随列表尾部——它是列表的尾部延伸而非独立主视觉，平面分层、无投影。页码状态由接入方持有，组件只上报翻页与每页条数意图；同模块导出 paginate 纯函数负责页码钳制与切片区间计算。

- **左侧每页条数下拉:** 原生 select、40px 高（钢线描边、4px 圆角、纸面白底），自绘 16px ChevronDown 替代原生箭头（pointer-events 穿透、右距 12px），aria-label"每页显示条数"；选项为闭集 5 / 10 / 20、默认 20，焦点沿用"描边转品牌蓝 + 3px 焦点环"既有输入框规范。
- **右侧翻页簇:** 四个 36px 方形描边图标按钮——lucide ChevronsLeft / ChevronLeft / ChevronRight / ChevronsRight（16px、strokeWidth 2），中文 aria-label 第一页 / 上一页 / 下一页 / 最后一页；按钮间以页码信息"第 X / Y 页 · 共 N 条"居中相隔（14px/600 墨蓝黑、tabular-nums 等宽数字、单行不折行、携带 aria-current="page"）。
- **状态:** 禁用 = 中性面底（action.disabled）+ 透明描边 + 雾灰图标 + not-allowed，不只降透明度；启用 = 纸面白底钢线描边深墨图标；hover 描边转品牌蓝、active 下沉 1px、focus-visible 走 3px 焦点环；prefers-reduced-motion 下停用过渡。单页时四按钮全部禁用，两页及以上首尾混合禁用。
- **接入语义:** 结果集为空（含加载骨架屏与筛选空态）不渲染分页栏；筛选/搜索或 pageSize 变化重置回第 1 页；删除导致页码越界由 paginate 钳制回 [1, pageCount]。

### EmptyState / LoadingState / ErrorPanel（状态面板族）

空态、加载、错误各有专属组件：EmptyState 居中呈现图标 + 标题 + 引导操作；ErrorPanel 是 1px 警示红全边框 + 浅红底的面板，左侧 CircleAlert 图标（18px，无外圈圆环装饰），正文墨蓝黑 14px/600、错误码青灰 12px 配等宽字体，右侧可选描边"重试"按钮；加载用按钮内联 spinner，不遮挡整页。提示与警示条（顶栏全局条、登录页提示）用全宽同族浅底整面铺色，不加全边框也不加侧边彩条；只有 ErrorPanel 叠加 1px 全边框。

## Do's and Don'ts

### Do:

- **Do** 状态徽章永远"图标 + 中文文字 + 颜色"三通道同时呈现（The Two-Channel Status Rule）。
- **Do** 间距、圆角、字号只取既有阶梯值（4/8/12/16/24/32/48；4/8/12/16；12/14/16/20/28）。
- **Do** 键盘焦点用 3px 浅蓝焦点环 + 描边转品牌蓝，保证可见性。
- **Do** 图标统一使用 lucide-react 按需导入，显式设置尺寸和线宽（如 size=14, strokeWidth=2.2）。
- **Do** 深浅成对使用状态色：深色字配同族浅底（如警示红 #BF2600 配 #FFEBE6）。
- **Do** 数值、百分比与时间戳用等宽数字（tabular-nums），刷新不跳动。
- **Do** 主操作簇吸附滚动视口底部（sticky 吸底 + 列内上下分布锚定列底），矮窗 900×670 下主操作始终可达。
- **Do** 含 sticky 子元素的圆角容器用裁切路径裁圆角（clip-path: inset(0 round 8px)），不用 overflow hidden。
- **Do** 容量与进度条自绘：薄雾灰轨道 + 左端原点 scaleX 变换填充（品牌蓝，超限转警示红），并携带 progressbar 角色与 aria 数值。
- **Do** 按钮与服务胶囊保持单行不折行，超长服务名以 18ch 省略号截断。
- **Do** 正文与背景对比度保持 WCAG AA。

### Don't:

- **Don't** 禁用状态只降低透明度——必须同时调整底色与文字色（雾灰 #97A0AF）。
- **Don't** 中文标题使用衬线或宋体回退（The One Family Rule）。
- **Don't** 给静止卡片加投影；阴影只属于对话框、抽屉、错误兜底卡与登录表单卡（The Flat-By-Default Rule）。
- **Don't** 给提示、警示或错误面板加侧边彩条——用同族浅底整面铺色（ErrorPanel 另加 1px 全边框）。
- **Don't** 用 Emoji、Unicode 特殊字符或英文字母充当图标。
- **Don't** 在组件里硬编码十六进制色值；只能引用 theme token（The Single Source Rule）。
- **Don't** 为桌面以外的设备设计响应式降级。
