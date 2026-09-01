# EasyFill 前端风格指南

> 版本：1.4
>
> 更新日期：2026-08-31
>
> 适用范围：EasyFill Electron Renderer 页面、组件和状态反馈
>
> 视觉基准：项目风格指南图片

## 1. 设计目标

EasyFill 的界面应体现“可靠、透明、可追溯”的桌面生产力工具气质。颜色用于建立操作层级和表达字段风险，不用于制造装饰性渐变或大面积氛围效果。

强制原则：

1. 只使用本指南定义的颜色 Token，组件内禁止散落十六进制颜色。
2. 主色用于关键动作和当前状态，不得大面积铺满页面。
3. 警告、冲突、缺失和危险操作必须同时使用文字或图标，不能只依赖颜色。
4. 同一个操作区域只允许一个 Primary Button。
5. Renderer 的颜色实现应集中在全局 Token 文件，业务组件只引用语义 Token。

### 1.1 中文字体

- 所有中文统一使用 `HarmonyOS Sans SC`、`MiSans`、`PingFang SC`、`Microsoft YaHei`、`sans-serif` 无衬线字体栈。
- 标题、品牌名、正文、表单、按钮和提示文字必须使用同一字体栈，只通过字号和字重建立层级。
- 禁止引入 `Source Han Serif SC`、`Songti SC`、`STSong` 或其他宋体、楷体、仿宋等中文衬线字体。
- 纯英文状态编号和机器错误码可使用等宽字体，中文标签不得包含在等宽字体范围内。

## 2. 核心色板

以下四个颜色值直接来自视觉基准图，是不可替换的品牌核心色。

| Token | 色值 | 角色 | 主要用途 |
|---|---|---|---|
| `brand-primary` | `#0052CC` | 主色 | 主按钮、当前导航、焦点、链接、Confirmed 状态、主进度 |
| `brand-secondary` | `#4C9AFF` | 辅助蓝 | Primary Hover、选中行背景、辅助进度、弱强调信息 |
| `brand-tertiary` | `#A33500` | 暖色强调 | Inferred 状态、需要注意的 AI 内容、编辑类强调、警告 |
| `neutral-surface` | `#F4F5F7` | 中性底色 | 页面卡片、输入区域、次级按钮、弱分区背景 |

### 2.1 辅助中性色

视觉基准图包含从黑色到浅灰的中性色阶，但没有标注具体数值。前端实现统一使用以下基线，不得由页面自行创建灰色：

| Token | 色值 | 用途 |
|---|---|---|
| `text-primary` | `#172B4D` | 标题、正文和高优先级数据 |
| `text-secondary` | `#5E6C84` | 说明、时间、来源位置和次级标签 |
| `text-disabled` | `#97A0AF` | 禁用文字和占位状态 |
| `border-default` | `#C1C7D0` | 输入框、分割线、Outlined Button |
| `border-subtle` | `#DFE1E6` | 表格行、卡片和弱分隔 |
| `surface-canvas` | `#EBECF0` | 应用画布和 AppShell 背景 |
| `surface-raised` | `#FFFFFF` | 对话框、抽屉和主要内容面板 |
| `inverted-surface` | `#172B4D` | Inverted Button 和深色提示区域 |

### 2.2 危险色

视觉基准图中的删除按钮使用独立红色，但没有标注色值。实现基线固定为：

| Token | 色值 | 用途 |
|---|---|---|
| `danger-default` | `#BF2600` | 删除、不可逆操作、Conflict 和阻断错误 |
| `danger-surface` | `#FFEBE6` | 危险操作弱背景、错误行背景 |

`brand-tertiary` 表示“需要注意但仍可继续”，`danger-default` 表示“冲突、失败或不可逆”。两者不得互换。

### 2.3 任务文件状态色

任务文件的“可用于分析”和“读取中”需要与字段审核状态分开，统一使用以下语义 Token：

| Token | 色值 | 用途 |
|---|---|---|
| `status-success` | `#1F845A` | 文件可用于分析、任务存储正常 |
| `status-success-surface` | `#DCFFF1` | 可用于分析的弱背景 |
| `status-processing` | `#007D95` | 正在读取、适配或检查容量 |
| `status-processing-surface` | `#E6FCFF` | 正在处理弱背景 |

## 3. 推荐 CSS Token

这些 Token 必须在 `src/renderer/src/styles/tokens.ts` 中定义，并由 styled-components `DefaultTheme` 暴露给组件。CSS 自定义属性用于全局样式、原生控件或非 styled-components 场景，不得形成第二套颜色来源。

```css
:root {
  --ef-color-primary: #0052cc;
  --ef-color-secondary: #4c9aff;
  --ef-color-tertiary: #a33500;
  --ef-color-neutral: #f4f5f7;

  --ef-color-text: #172b4d;
  --ef-color-text-secondary: #5e6c84;
  --ef-color-text-disabled: #97a0af;
  --ef-color-border: #c1c7d0;
  --ef-color-border-subtle: #dfe1e6;
  --ef-color-canvas: #ebecf0;
  --ef-color-surface: #ffffff;
  --ef-color-inverted: #172b4d;

  --ef-color-danger: #bf2600;
  --ef-color-danger-surface: #ffebe6;

  --ef-color-primary-hover: color-mix(in srgb, #0052cc 86%, #172b4d);
  --ef-color-primary-pressed: color-mix(in srgb, #0052cc 72%, #172b4d);
  --ef-color-primary-subtle: color-mix(in srgb, #0052cc 10%, white);
  --ef-color-secondary-subtle: color-mix(in srgb, #4c9aff 14%, white);
  --ef-color-tertiary-subtle: color-mix(in srgb, #a33500 10%, white);

  --ef-focus-ring: 0 0 0 3px color-mix(in srgb, #4c9aff 40%, transparent);
}
```

若目标平台不支持 `color-mix()`，应在全局 Token 文件中预计算对应值，不得在业务组件中临时替换。

## 4. 按钮规范

### 4.1 通用尺寸

| 属性 | 默认值 | 约束 |
|---|---:|---|
| 高度 | `36px` | 表格紧凑操作可使用 `32px` |
| 水平内边距 | `16px` | 图标按钮不使用该值 |
| 图标按钮 | `36px × 36px` | 图标视觉尺寸 `16px` |
| 圆角 | `4px` | 不使用胶囊按钮作为默认样式 |
| 字号 | `14px` | 按钮文案使用中等字重 |
| 图标间距 | `8px` | 图标位于文案左侧 |

按钮文案应使用明确动词，例如“开始分析”“确认填写”“导出 Excel”，避免只有“确定”。

### 4.2 Primary Button

```text
背景：#0052CC
文字/图标：#FFFFFF
Hover：primary-hover
Pressed：primary-pressed
Focus：secondary focus ring
```

使用位置：

- 登录、注册提交；
- “新建填表任务”“添加来源文件”；
- “开始分析”“继续审核”“确认填写”；
- “导出 Excel”；
- 对话框中的唯一主动作。

禁止位置：

- 每一行表格的普通操作；
- “删除”“清空”“取消”；
- 同一区域内并列多个 Primary Button。

### 4.3 Secondary Button

```text
背景：#F4F5F7
文字/图标：#172B4D
Hover：secondary-subtle
边框：默认无边框
```

使用位置：

- “查看详情”“重新检查”“查看报告”；
- 非主流程的辅助操作；
- 与 Primary Button 并列时的次要动作；
- 筛选、排序和视图切换。

### 4.4 Inverted Button

```text
背景：#172B4D
文字/图标：#FFFFFF
```

仅用于深色提示区、离线状态区域或需要从浅色内容中明显分离的独立动作。普通表单和对话框不得使用 Inverted Button 代替 Primary Button。

### 4.5 Outlined Button

```text
背景：透明或 #FFFFFF
边框：1px solid #C1C7D0
文字/图标：#172B4D
Hover 边框：#4C9AFF
```

使用位置：

- “取消”“返回修改”“保持为空”；
- 文件选择前的“浏览文件”；
- 低优先级且需要保留按钮轮廓的操作。

### 4.6 Tertiary Action Button

```text
背景：#A33500
文字/图标：#FFFFFF
```

只用于需要用户注意但不具有破坏性的动作：

- 编辑 AI 推断内容；
- 打开 Inferred 字段处理；
- 确认需要复核的警告项。

不得用于删除、阻断错误或普通导航。

### 4.7 Danger Button

```text
背景：#BF2600
文字/图标：#FFFFFF
```

只用于不可逆操作：

- 删除任务；
- 删除已生成的任务产物；
- 清除本地数据库；
- 撤销 Provider 授权。

Danger Button 必须配合二次确认，并在确认框中说明影响范围。列表默认只展示红色图标按钮或文字按钮，不放置大面积红色主按钮。

### 4.8 Label Button

视觉基准图中的蓝色“图标 + Label”按钮用于紧凑动作标签：

```text
背景：#0052CC
文字/图标：#FFFFFF
高度：32px
```

适合“查看来源”“已选择”“应用筛选”等上下文动作，不作为页面主要提交按钮。

### 4.9 禁用与加载状态

- 禁用按钮背景使用 `#F4F5F7`，文字使用 `#97A0AF`。
- 禁用状态不得只降低透明度，以免文字对比度过低。
- 加载时保留按钮原宽度，左侧显示进度图标并禁用重复点击。
- Primary Button 加载文案应描述当前动作，例如“正在分析”，不得只显示“加载中”。

## 5. 业务状态颜色

### 5.1 字段状态

| 状态 | 文字/图标 | 弱背景 | 使用规则 |
|---|---|---|---|
| `Confirmed` | `#0052CC` | `primary-subtle` | 有可靠证据或用户已确认，可正常进入填写 |
| `Inferred` | `#A33500` | `tertiary-subtle` | AI 推断或生成，必须提示人工审核 |
| `Conflict` | `#BF2600` | `#FFEBE6` | 多来源值冲突，必须由用户选择 |
| `Missing` | `#5E6C84` | `#F4F5F7` | 无可靠答案，使用空心图标和“缺失”文字 |

同一字段卡片只在左边框、状态标签和图标使用状态色，正文区域保持中性底色，避免整张卡片高饱和填充。

### 5.2 任务、文件与容量状态

| 状态 | 颜色 | 示例 |
|---|---|---|
| 正常进行 | `#0052CC` | 文件准备中、容量检查中、分析中、填写中、校验中 |
| 等待用户 | `#A33500` | 待处理、待确认、授权即将过期 |
| 已完成 | `#0052CC` + 完成图标 | 文件可用于分析、容量足够、任务已完成、Provider 正常 |
| 失败/阻断 | `#BF2600` | 文件读取失败、容量超限、Provider 认证失败、导出失败 |
| 未开始/不可用 | `#5E6C84` | 待选择文件、容量未知、服务未配置 |

“正常”和“已完成”使用相同蓝色体系，通过图标和文字区分，不为完成状态额外引入绿色。

## 6. 页面用色

### 6.1 AppShell

- 应用画布：`surface-canvas`。
- 侧栏和主要内容面板：`surface-raised`。
- 当前导航：Primary 实底或 Primary 图标加 `primary-subtle` 背景。
- 未选导航：`text-secondary`，Hover 使用 `neutral-surface`。
- 顶部任务存储和 Provider 状态使用状态图标与文字，不显示大面积彩色横条。

### 6.2 登录与注册

- 页面背景使用 `surface-canvas`，表单容器使用白色。
- 提交按钮使用 Primary。
- 输入框 Focus 使用 Primary 边框和 Secondary Focus Ring。
- 登录错误使用 Danger 文字和弱背景，不改变整个表单背景。

### 6.3 新建任务与任务文件

- “开始分析”是页面唯一 Primary；“添加来源文件”和“保存草稿”使用 Secondary。
- 文件读取和容量检查中的进度条使用 Primary，局部阶段可使用 Secondary。
- 可用于分析使用 Primary 状态图标；读取失败和容量超限使用 Danger；等待和未知使用 Neutral。
- 选中文件行使用 `secondary-subtle`，不得使用整行 Primary 实底。
- 移除文件使用中性图标按钮；删除整个任务使用 Danger，并要求二次确认。

### 6.4 分析进度页

- 当前阶段：Primary。
- 已完成阶段：Primary + 完成图标。
- 后续阶段：Neutral。
- 需要人工介入：Tertiary。
- 失败阶段：Danger。
- 多段进度图中 Primary 表示总进度，Secondary 表示当前子任务，Tertiary 表示等待人工处理。

### 6.5 风险字段处理页

- Confirmed 字段默认收起，使用 Primary 状态标签。
- Inferred 使用 Tertiary 左边框、标签和编辑按钮。
- Conflict 使用 Danger 左边框和标签，候选值主体仍保持白色。
- Missing 使用 Neutral 边框，输入后转为 Primary Focus 状态。
- “查看来源”使用 Label Button 或 Primary 文本链接。

### 6.6 填写审核页

- 主列表保持中性，状态色只用于标签和图标。
- “确认填写”使用 Primary。
- “返回修改”使用 Outlined。
- 覆盖原有单元格的警告使用 Tertiary，不使用 Danger，除非会造成数据丢失且不可恢复。

### 6.7 结果与校验报告

- 完成度、证据覆盖率等主指标使用 Primary。
- AI 推断数量使用 Tertiary。
- 冲突、阻断错误和导出失败使用 Danger。
- 缺失数量使用 Neutral 深色。
- 图表最多同时使用 Primary、Secondary、Tertiary、Neutral 四组颜色；Danger 只标记异常点。

### 6.8 Provider 设置

- Provider 健康、认证有效：Primary 图标和文字。
- 健康降级、授权临近过期：Tertiary。
- 不可用、认证失败、授权过期：Danger。
- 未配置：Neutral。
- 客户端只展示状态，不使用颜色暗示用户可以直接编辑密钥。

## 7. 输入框、搜索和焦点

```text
背景：#F4F5F7 或 #FFFFFF
默认边框：#C1C7D0
文字：#172B4D
占位文字：#5E6C84
Focus 边框：#0052CC
Focus Ring：secondary focus ring
错误边框：#BF2600
```

- 搜索框左侧图标使用 `text-secondary`。
- 错误信息放在输入框下方，并说明原因和下一步操作。
- 输入框 Focus 不使用 Tertiary，避免与警告状态混淆。

## 8. 图标规范

- 默认图标使用 `text-primary` 或 `text-secondary`。
- 当前导航和高优先级动作使用 Primary。
- AI 推断编辑使用 Tertiary。
- 删除、冲突和阻断错误使用 Danger。
- 图标不能单独承担状态语义，必须有 Tooltip、可访问名称或相邻文字。
- 彩色图标按钮最多同时出现三个，避免工具栏形成无层级的颜色集合。

## 9. 可访问性约束

- 正文与背景的对比度至少达到 WCAG AA。
- Primary、Tertiary 和 Danger 实底按钮统一使用白色文字。
- 不使用 Secondary 蓝色作为白底小字号正文。
- Focus Ring 必须可见，不能通过 `outline: none` 移除后不提供替代。
- Confirmed、Inferred、Conflict、Missing 必须同时显示文本或图标形状。
- 所有 Hover 交互必须同时具备键盘 Focus 状态。

## 10. Ant Design Token 映射

如果项目引入 Ant Design，统一在主题入口映射，不在组件 Props 中重复传色值：

```ts
const theme = {
  token: {
    colorPrimary: '#0052CC',
    colorLink: '#0052CC',
    colorInfo: '#4C9AFF',
    colorWarning: '#A33500',
    colorError: '#BF2600',
    colorText: '#172B4D',
    colorTextSecondary: '#5E6C84',
    colorBorder: '#C1C7D0',
    colorBgLayout: '#EBECF0',
    colorBgContainer: '#FFFFFF',
    borderRadius: 4
  }
}
```

该映射只定义颜色与基础圆角，不代表项目当前已经安装 Ant Design。

## 10.1 styled-components Theme 映射

项目当前使用 `styled-components` v6。页面和组件优先读取语义 Theme，不直接读取十六进制颜色：

```ts
export const easyFillTheme = {
  colors: {
    action: {
      primary: '#0052CC',
      primaryHover: 'var(--ef-color-primary-hover)',
      secondary: '#F4F5F7',
      danger: '#BF2600'
    },
    field: {
      confirmed: '#0052CC',
      inferred: '#A33500',
      conflict: '#BF2600',
      missing: '#5E6C84'
    },
    text: {
      primary: '#172B4D',
      secondary: '#5E6C84',
      disabled: '#97A0AF'
    },
    surface: {
      canvas: '#EBECF0',
      default: '#F4F5F7',
      raised: '#FFFFFF'
    },
    border: {
      default: '#C1C7D0',
      subtle: '#DFE1E6'
    }
  }
} as const
```

实际代码必须从 `tokens.ts` 组合 Theme，示例中的十六进制值仅用于说明映射关系，不能复制成第二份常量。

## 10.2 Wrapper 与子元素样式约定

每个页面或组件文件只允许创建一个本地 styled component，固定命名为 `Wrapper`，固定使用 `styled.div`。`Wrapper` 是样式作用域，不用于替代内部控件的语义标签。

所有子元素必须：

- 在 JSX 中使用原生语义标签或已有 React 组件；
- 通过 `className` 标识用途；
- 在 `Wrapper` 模板字符串内通过类选择器设置样式；
- 使用 kebab-case 和 BEM 风格类名，例如 `.profile-card__title`、`.profile-card__action`、`.profile-card--selected`；
- 视觉状态统一通过修饰类表示，不使用 `styled.div<Props>` 或 `$status`、`$active` 等 styled props。

标准写法：

```tsx
type FieldStatusType = 'confirmed' | 'inferred' | 'conflict' | 'missing'

const Wrapper = styled.div`
  .field-card__title {
    color: ${({ theme }) => theme.colors.text.primary};
  }

  .field-card__status {
    color: ${({ theme }) => theme.colors.text.secondary};
  }

  .field-card__status--confirmed {
    color: ${({ theme }) => theme.colors.field.confirmed};
  }

  .field-card__status--inferred {
    color: ${({ theme }) => theme.colors.field.inferred};
  }

  .field-card__status--conflict {
    color: ${({ theme }) => theme.colors.field.conflict};
  }

  .field-card__status--missing {
    color: ${({ theme }) => theme.colors.field.missing};
  }

  .field-card__action {
    border: 1px solid ${({ theme }) => theme.colors.action.primary};
    color: ${({ theme }) => theme.colors.action.primary};
  }
`

export function FieldCard({ status }: { status: FieldStatusType }) {
  return (
    <Wrapper>
      <h3 className="field-card__title">姓名</h3>
      <span className={`field-card__status field-card__status--${status}`}>
        {status}
      </span>
      <button className="field-card__action" type="button">
        查看来源
      </button>
    </Wrapper>
  )
}
```

禁止写法：

```tsx
const StyledTitle = styled.h3``
const StyledButton = styled.button``
const StyledStatus = styled.span``
```

`styles/GlobalStyle.ts` 中的 `createGlobalStyle` 是基础设施例外，只能包含 reset、基础排版和全局背景，不能写页面业务样式。

## 11. 禁止事项

- 禁止使用紫色渐变作为 AI 功能默认视觉。
- 禁止在业务组件中硬编码新的蓝色、橙色、红色或灰色。
- 禁止在一个页面或组件文件中声明多个 styled component；只能声明一个基于 `styled.div` 的 `Wrapper`。
- 禁止用 `StyledButton`、`StyledInput` 等 styled 子组件代替 `className`；子元素样式必须写在 `Wrapper` 内。
- 禁止把 Secondary 蓝色用于大段正文。
- 禁止用 Tertiary 表示删除。
- 禁止用 Danger 强调普通提示或营销内容。
- 禁止整页使用 Primary 实底背景。
- 禁止仅通过红、蓝、橙区分状态而不显示文字。
- 禁止为了“更像 AI”增加发光、霓虹和高频渐变动画。

## 12. 实施检查表

- [ ] 所有颜色来自全局 Token。
- [ ] 每个页面或组件文件只声明一个基于 `styled.div` 的 `Wrapper`。
- [ ] 所有子元素通过 `className` 在 `Wrapper` 内设置样式。
- [ ] 每个页面只有一个主要动作。
- [ ] Conflict、Missing、Inferred 均有文字和图标。
- [ ] 删除操作使用 Danger 并有二次确认。
- [ ] 输入、按钮和导航具备键盘 Focus 状态。
- [ ] Provider 状态与字段状态遵循同一语义映射。
- [ ] 图表没有把 Danger 当作普通系列色。
- [ ] Windows 和 macOS 均检查文字与背景对比度。
