# 自用 PDF 修改工具

[English](README.md) | [简体中文](README.zh-CN.md)

这是一个本机运行的 PDF 页面管理工具，使用 React/TypeScript 界面和 Python PDF 处理引擎。界面默认英文，可点击右上角语言按钮切换简体中文。文件由绑定在本机回环地址上的服务处理。

## 功能

- **合并 PDF：** 拖入多个文件、调整顺序后合并并下载。
- **替换页面：** 目标页和来源页支持连续或非连续页码；可以从多个 PDF 选择来源，并预览替换前后的页面。
- **页面缩略图：** 在浏览器中预览页面，缩略图选择会同步到页码输入框。
- **旋转页面：** 可旋转单页、所选页面或全部页面；缩略图会显示待处理方向。
- **批量替换：** 将一套替换规则用于多个目标 PDF，逐份校验并下载包含处理清单的 ZIP。
- **规则模板：** 在当前浏览器保存可复用页码规则和来源文件名。模板不会保存 PDF 内容。
- **输出校验：** 下载前重新打开生成的 PDF，并检查页数和页面结构。
- **替换与撤销：** 页面替换、旋转和合并都支持另存或直接替换原文件。合并时可选择一个输入 PDF 作为替换目标；打开文件后才会启用直接替换。原始字节保存在当前页面会话的撤销栈中，替换后可恢复。
- **本机处理：** 浏览器只向本机服务发送文件，不使用在线 PDF 服务。
- **中英界面：** 默认英文，右上角可切换 English / 简体中文，并记住选择。

## 技术栈

- 前端：React、TypeScript、Vite 和 PDF.js。
- 本地 API 与 PDF 引擎：Python、FastAPI 和 pypdf。
- 页面预览：PDF.js 在浏览器中渲染；文档处理由本机 API 完成。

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

启动器会在 `http://127.0.0.1:8000` 启动本地服务，并打开默认浏览器。关闭启动器窗口即可停止服务。首次运行本地界面前需要构建一次前端。

### 前端开发

在两个终端分别启动 API 和 Vite 开发服务器：

```powershell
# 在项目根目录运行
.\.venv\Scripts\python -m uvicorn web_server:app --host 127.0.0.1 --port 8000
```

```powershell
# 在 frontend 目录运行
npm run dev
```

开发界面地址为 `http://127.0.0.1:5173`；Vite 会将 `/api` 请求转发给本机 Python 服务。

## 使用方法

1. 从左侧选择合并、替换、旋转或批量处理。
2. 将 PDF 拖入文件区域，或浏览选择文件。
3. 在缩略图中选择页面，或输入页码表达式，例如 `2,5,8-10`。来源页码也支持 `all`。
4. 执行操作。界面会显示处理状态，校验输出 PDF 后由浏览器下载结果。

模板保存在当前浏览器的本地存储中，只包含页码规则和文件名。载入模板后需要重新选择来源 PDF。

## 命令行与旧版界面

- `replace_pdf_page.py`：使用同目录的 `2.pdf` 替换 `1.pdf` 的第 7 页。
- `pdf_tool_gui.py`：保留的 Tkinter 桌面界面。

## 当前限制

- 暂不支持加密 PDF。
- 直接替换需要浏览器支持 File System Access API，并通过对应的文件选择按钮打开目标 PDF。撤销备份保存在当前标签页内存中。
- 替换操作会将同一来源页码表达式应用到每一个来源 PDF。
- 批量输出为 ZIP；单个文件失败会记录在 `batch-results.json` 中。
- 处理过程中显示活动进度，不估算剩余时间。
