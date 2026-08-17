// 颜色值唯一来源于前端风格指南，业务组件不得另写十六进制品牌色或状态色。
export const colorTokens = {
  brandPrimary: '#0052CC',
  brandSecondary: '#4C9AFF',
  brandTertiary: '#A33500',
  neutralSurface: '#F4F5F7',
  textPrimary: '#172B4D',
  textSecondary: '#5E6C84',
  textDisabled: '#97A0AF',
  borderDefault: '#C1C7D0',
  borderSubtle: '#DFE1E6',
  surfaceCanvas: '#EBECF0',
  surfaceRaised: '#FFFFFF',
  invertedSurface: '#172B4D',
  dangerDefault: '#BF2600',
  dangerSurface: '#FFEBE6',
  statusSuccess: '#1F845A',
  statusSuccessSurface: '#DCFFF1',
  statusProcessing: '#007D95',
  statusProcessingSurface: '#E6FCFF',
  primaryHover: '#0747A6',
  primaryPressed: '#053F91',
  primarySubtle: '#E9F2FF',
  secondarySubtle: '#DEEBFF',
  tertiarySubtle: '#FFF0E5',
  overlay: 'rgba(9, 30, 66, 0.54)',
  shadow: 'rgba(9, 30, 66, 0.16)',
  transparent: 'transparent'
} as const

// 所有中文统一使用正文和按钮同款无衬线字体栈，禁止标题回退到宋体。
const chineseSansFontStack =
  "'HarmonyOS Sans SC', 'MiSans', 'PingFang SC', 'Microsoft YaHei', sans-serif"

// 间距、圆角和排版 Token 形成统一桌面密度，避免组件自行创造尺寸。
export const spacingTokens = {
  xs: '4px',
  sm: '8px',
  md: '12px',
  lg: '16px',
  xl: '24px',
  xxl: '32px',
  xxxl: '48px'
} as const

export const radiusTokens = {
  sm: '4px',
  md: '8px',
  lg: '12px',
  xl: '16px'
} as const

export const typographyTokens = {
  fontFamily: chineseSansFontStack,
  fontFamilyDisplay: chineseSansFontStack,
  sizeXs: '12px',
  sizeSm: '14px',
  sizeMd: '16px',
  sizeLg: '20px',
  sizeXl: '28px',
  lineHeightCompact: 1.35,
  lineHeightDefault: 1.6,
  weightRegular: 400,
  weightMedium: 600,
  weightBold: 700
} as const

export const motionTokens = {
  fast: '120ms ease',
  normal: '180ms ease'
} as const

export const shadowTokens = {
  raised: `0 8px 24px ${colorTokens.shadow}`,
  focus: `0 0 0 3px ${colorTokens.secondarySubtle}`
} as const
