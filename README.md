# Self-use PDF Modify Tool

一个使用 React/TypeScript 网页界面和 Python PDF 引擎的本地 PDF 页面管理工具。界面参考 Stirling-PDF 的文件工作区与分步操作方式，项目代码独立实现；所有文档由本机回环地址上的服务处理。

## 功能

- **合并 PDF：** 拖放多个文件、拖动排序，并合并下载。
- **页面替换：** 目标页和来源页支持连续/非连续页码；可从多个来源 PDF 选页，并预览替换前后效果。
- **缩略图操作：** 浏览器中直接显示 PDF 页面缩略图，点击选页；替换页码输入会与缩略图选择同步。
- **页面旋转：** 单页卡片可独立旋转；也可多选后批量旋转，或旋转全部页面。页面方向会即时显示在缩略图上。
- **批量替换：** 对多份原 PDF 应用同一套规则，逐份校验后打包为 ZIP，并附处理清单。
- **模板：** 在当前浏览器保存常用页码规则与来源文件名；PDF 内容不会保存进模板。
- **输出校验：** 处理引擎重新打开生成的 PDF，校验页数和页面结构后才提供下载。
- **本地处理：** 浏览器只向 `127.0.0.1` 本机服务发送文件，不连接在线 PDF 服务。

## 技术栈

- 前端：React、TypeScript、Vite、PDF.js。
- PDF 引擎与本地 API：Python、FastAPI、pypdf。
- 页面预览：PDF.js 在浏览器本地渲染；文件数据由本机 API 处理。

## 安装与启动（Windows）

需要 Python 3.10+、Node.js 20+ 和 npm。

```powershell
python -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements.txt
cd frontend
npm install
npm run build
cd ..
python run_web_app.py
```

启动脚本会在 `http://127.0.0.1:8000` 开启本机服务并打开默认浏览器。关闭启动脚本窗口即可停止服务。生产运行时需要先完成一次前端构建。

### 前端开发

在两个终端分别运行：

```powershell
# 项目根目录：启动本地 PDF API
.\.venv\Scripts\python -m uvicorn web_server:app --host 127.0.0.1 --port 8000
```

```powershell
# frontend 目录：启动 Vite 热更新界面
npm run dev
```

开发界面地址为 `http://127.0.0.1:5173`，`/api` 请求由 Vite 转发给本机 Python 服务。

## 使用

1. 从左侧选合并、替换、旋转或批量处理。
2. 将 PDF 拖到文件框，或浏览选择文件。
3. 在页面缩略图中点选页面；页码也可手动输入，例如 `2,5,8-10`。来源页码可以是 `all` 或 `1,3,5-7`。
4. 执行操作。处理期间界面显示状态；输出会重新打开校验，再下载到浏览器的下载目录。

模板保存在当前浏览器的本地存储中，只保存规则和文件名。载入模板后需重新选择来源 PDF。

## 命令行与旧版界面

- `replace_pdf_page.py`：固定使用同目录 `2.pdf` 替换 `1.pdf` 第 7 页。
- `pdf_tool_gui.py`：保留的 Tkinter 桌面备用界面。

## 当前限制

- 加密 PDF 暂不支持。
- 替换目标页和多个来源 PDF 共用各自的页码表达式；同一来源页码表达式应用到每个来源文件。
- 批量处理的输出为 ZIP，单个失败的文件会列在 `batch-results.json` 中。
- 处理状态显示后台进度动画，不估算剩余时间。

