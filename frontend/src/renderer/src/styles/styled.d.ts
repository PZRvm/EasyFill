import 'styled-components'
import type { EasyFillTheme } from './theme'

// 扩展 styled-components 默认主题，使所有语义 Token 都具备完整类型提示。
declare module 'styled-components' {
  export interface DefaultTheme extends EasyFillTheme {}
}
