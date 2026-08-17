import {
  colorTokens,
  motionTokens,
  radiusTokens,
  shadowTokens,
  spacingTokens,
  typographyTokens
} from './tokens'

// Theme 将原始 Token 组织成语义字段，组件只关心用途而不是具体色值。
export const easyFillTheme = {
  colors: {
    action: {
      primary: colorTokens.brandPrimary,
      primaryHover: colorTokens.primaryHover,
      primaryPressed: colorTokens.primaryPressed,
      secondary: colorTokens.neutralSurface,
      secondaryHover: colorTokens.secondarySubtle,
      tertiary: colorTokens.brandTertiary,
      danger: colorTokens.dangerDefault,
      inverted: colorTokens.invertedSurface,
      disabled: colorTokens.neutralSurface
    },
    field: {
      confirmed: colorTokens.brandPrimary,
      inferred: colorTokens.brandTertiary,
      conflict: colorTokens.dangerDefault,
      missing: colorTokens.textSecondary
    },
    statusSurface: {
      confirmed: colorTokens.primarySubtle,
      inferred: colorTokens.tertiarySubtle,
      conflict: colorTokens.dangerSurface,
      missing: colorTokens.neutralSurface
    },
    // 文件解析状态与字段审核语义分开，避免同一颜色表示不同业务含义。
    fileStatus: {
      parsed: colorTokens.statusSuccess,
      parsedSurface: colorTokens.statusSuccessSurface,
      processing: colorTokens.statusProcessing,
      processingSurface: colorTokens.statusProcessingSurface
    },
    text: {
      primary: colorTokens.textPrimary,
      secondary: colorTokens.textSecondary,
      disabled: colorTokens.textDisabled,
      inverse: colorTokens.surfaceRaised,
      danger: colorTokens.dangerDefault,
      warning: colorTokens.brandTertiary,
      link: colorTokens.brandPrimary
    },
    surface: {
      canvas: colorTokens.surfaceCanvas,
      default: colorTokens.neutralSurface,
      raised: colorTokens.surfaceRaised,
      inverted: colorTokens.invertedSurface,
      overlay: colorTokens.overlay,
      danger: colorTokens.dangerSurface,
      warning: colorTokens.tertiarySubtle
    },
    border: {
      default: colorTokens.borderDefault,
      subtle: colorTokens.borderSubtle,
      focus: colorTokens.brandPrimary,
      danger: colorTokens.dangerDefault
    },
    transparent: colorTokens.transparent
  },
  spacing: spacingTokens,
  radii: radiusTokens,
  typography: typographyTokens,
  motion: motionTokens,
  shadows: shadowTokens
} as const

export type EasyFillTheme = typeof easyFillTheme
