// 当前页面仅用于确认 Renderer 能在安全沙箱中正常启动，业务界面将在后续步骤实现。
function App(): React.JSX.Element {
  return (
    <main>
      <h1>EasyFill</h1>
      <p>前端安全基础设施已就绪。</p>
    </main>
  )
}

// 导出根组件，由 Renderer 入口挂载到页面根节点。
export default App
