"""Launch the local PDF workbench and open it in the default browser."""

from __future__ import annotations

import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path


URL = "http://127.0.0.1:8000/"
HEALTH_URL = "http://127.0.0.1:8000/api/health"
ROOT = Path(__file__).resolve().parent


def main() -> None:
    frontend = ROOT / "frontend" / "dist"
    if not frontend.is_dir():
        raise SystemExit("前端尚未构建。请先运行：cd frontend; npm install; npm run build")
    local_python = ROOT / ".venv" / "Scripts" / "python.exe"
    python = str(local_python) if local_python.is_file() else sys.executable
    server = subprocess.Popen(
        [python, "-m", "uvicorn", "web_server:app", "--host", "127.0.0.1", "--port", "8000"],
        cwd=ROOT,
        stdin=subprocess.DEVNULL,
    )
    try:
        for _ in range(120):
            if server.poll() is not None:
                raise RuntimeError("本地 PDF 服务启动失败。请先安装 requirements.txt 中的依赖。")
            try:
                with urllib.request.urlopen(HEALTH_URL, timeout=1):
                    break
            except (urllib.error.URLError, TimeoutError):
                time.sleep(0.25)
        else:
            raise RuntimeError("等待本地 PDF 服务启动超时。")
        webbrowser.open(URL)
        print(f"PDF workbench opened in your browser: {URL}")
        print("Close this launcher to stop the local service.")
        server.wait()
    except KeyboardInterrupt:
        pass
    finally:
        if server.poll() is None:
            server.terminate()
            server.wait(timeout=5)


if __name__ == "__main__":
    main()

