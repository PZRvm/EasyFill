import { createGlobalStyle } from 'styled-components'

// GlobalStyle 只处理 reset、基础排版和桌面应用行为，不包含任何业务界面样式。
export const GlobalStyle = createGlobalStyle`
  *,
  *::before,
  *::after {
    box-sizing: border-box;
  }

  :root {
    color: ${({ theme }) => theme.colors.text.primary};
    background: ${({ theme }) => theme.colors.surface.canvas};
    font-family: ${({ theme }) => theme.typography.fontFamily};
    font-synthesis: none;
    text-rendering: optimizeLegibility;
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
  }

  html,
  body,
  #root {
    min-width: 900px;
    min-height: 100%;
    margin: 0;
  }

  body {
    min-height: 100vh;
    overflow: auto;
    background: ${({ theme }) => theme.colors.surface.canvas};
  }

  button,
  input,
  select,
  textarea {
    font: inherit;
  }

  button,
  select {
    cursor: pointer;
  }

  button:disabled,
  input:disabled,
  select:disabled,
  textarea:disabled {
    cursor: not-allowed;
  }

  a {
    color: ${({ theme }) => theme.colors.text.link};
  }

  ::selection {
    color: ${({ theme }) => theme.colors.text.primary};
    background: ${({ theme }) => theme.colors.statusSurface.confirmed};
  }
`
