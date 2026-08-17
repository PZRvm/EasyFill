import type { PropsWithChildren } from 'react'
import { ThemeProvider } from 'styled-components'
import { GlobalStyle } from '../../styles/GlobalStyle'
import { easyFillTheme } from '../../styles/theme'

// 应用根节点只挂载一次 ThemeProvider 和 GlobalStyle，页面不得重复创建主题上下文。
export function StyleProvider({ children }: PropsWithChildren): React.JSX.Element {
  return (
    <ThemeProvider theme={easyFillTheme}>
      <GlobalStyle />
      {children}
    </ThemeProvider>
  )
}
