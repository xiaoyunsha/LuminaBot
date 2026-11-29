import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import 'mdui/mdui.css'
import { setTheme, setColorScheme } from 'mdui'
import './index.css'

// 跟随系统深浅色；以品牌蓝生成 Material You 色板
setTheme('auto')
setColorScheme('#4d6bfe')

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
