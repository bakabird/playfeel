# 游感 Playfeel

把一段游戏实录变成一份可以回看原片的体验报告。你可以读概述和短评，逐条检查玩家遇到的障碍，再把选中的问题连同截图分享给开发者或 Agent。

## 先打开游感

1. 安装 [Node.js 24](https://nodejs.org/en/download) 和随附的 npm。
2. [下载项目 ZIP](https://github.com/bakabird/playfeel/archive/refs/heads/main.zip)，解压后打开项目文件夹。
3. 按系统打开下表中的启动器。首次启动会联网准备依赖，然后打开浏览器。

| 系统 | 启动方式 |
| --- | --- |
| Windows | 双击 `Playfeel.cmd` |
| macOS | 双击 `Playfeel.command` |
| Linux | 右键点击 `Playfeel.sh`，选择「作为程序运行」。必要时先在文件属性中允许执行 |

启动器和初始化向导会复用现有的 FFmpeg 和 ffprobe。缺少的工具会下载到项目的 `.cache/runtime/`。两项合计约 57～133 MiB，具体取决于系统。游感不会修改系统路径。[查看下载来源或跳过下载](docs/guide.md#视频工具)

**想先看效果？** 首次打开时，关闭「评测设置」，点 **查看评测示例**。你会看到《灯塔快递》第一关的短评和体验问题。这份虚构示例无需录像、FFmpeg 或模型账号。

使用期间请保留启动窗口。关闭网页后，再次打开启动器即可回到游感。要停止服务，在启动窗口按 `Ctrl+C`。

<details>
<summary>查看启动成功后的首页</summary>

![游感首页。顶部提供评测设置和评测示例，下方可选择录像及分析方案。](docs/images/home.png)

</details>

### 习惯用终端？

在包含 `package.json` 的文件夹打开终端。首次运行初始化向导，完成后运行启动命令。以后只需启动。

| 系统 | 初始化 | 启动并打开浏览器 |
| --- | --- | --- |
| macOS / Linux | `./setup` | `./run` |
| Windows PowerShell | `.\setup.cmd` | `.\run.cmd` |

向导中用方向键或数字选择，按回车确认，按 `Q` 退出。

- **先看示例** 会跳过模型配置。
- **评测自己的游戏** 会检查视频工具，读取 OMP 中的图文模型。选择模型和思考档位后，确认保存。工具还没装好时，可以稍后再配置。

用 `./setup --yes` 可直接准备依赖和视频工具，跳过模型配置。只想看示例时，可用 `./setup --yes --skip-media-download`。Windows 把 `./setup` 换成 `.\setup.cmd`。

也可以继续用 `npm start`，然后手动打开窗口显示的地址。默认地址是 [http://127.0.0.1:4380](http://127.0.0.1:4380)。`npm start` 和 `./run` 不会自动下载视频工具。

## 评测自己的游戏

下面的工具只需装在运行游感的电脑上。另一台设备可通过 [SSH 转发](docs/guide.md#通过-ssh-访问)访问同一份资料库和评测记录。

### 1. 安装模型客户端

如果「评测设置」显示 `FFmpeg · ffprobe`，只需安装 Oh My Pi（OMP）。视频工具下载失败时，可按最后一列手动安装。

| 系统 | 安装 Oh My Pi（OMP） | 手动安装视频工具（可选） |
| --- | --- | --- |
| macOS · Homebrew | `brew install can1357/tap/omp` | `brew install ffmpeg` |
| Linux · Ubuntu | [官方 Linux 安装步骤](https://github.com/can1357/oh-my-pi#install) | `sudo apt update && sudo apt install ffmpeg` |
| Windows · PowerShell | [官方 Windows 安装步骤](https://github.com/can1357/oh-my-pi#install) | `winget install Gyan.FFmpeg` |

在新终端运行以下命令，按提示连接自己的模型提供方。选择支持**图片、文字和工具调用**的模型。账号凭据在 OMP 中配置。

```sh
omp setup
```

### 2. 在首页选择模型

1. 如果安装工具时游感正在运行，在启动窗口按 `Ctrl+C` 停止服务，再重新打开启动器。
2. 在首页点 **评测设置**。确认「视频处理」显示 `FFmpeg · ffprobe`，OMP 显示可用的图文模型。
3. 选择模型和思考档位，点 **保存并返回**。下次启动会沿用这些设置。

### 3. 生成第一份报告

点 **选择视频**，建议先试一段 3～5 分钟的 MP4。保留 **速评 · 10 分钟**，等录像入库后点 **开始分析**。报告完成后，点击体验问题中的证据回看原片。也可以从「请求记录」重新打开报告。

- 支持 MP4、MOV、WebM，最长 2 小时。10 分钟以内的录像，本机访问默认用原生 FFmpeg 压缩。通过远程域名访问时，浏览器先用 FFmpeg.wasm 压缩再上传。
- 首页和资料库的「录像处理」可切换处理方式。浏览器会记住选择。超过 10 分钟的录像始终上传原片。原片上传上限为 8 GiB，短录像压缩后上限为 250 MiB。[了解处理方式](docs/guide.md#资料库)
- 速评适合先找具体问题。深评还会分析多个场景之间的联系。10 分钟和 60 分钟均为目标用时。
- 录像和报告默认保存在运行游感的电脑上。评测会把所需画面和文字发给模型提供方，可能产生费用。请确认你有权处理这些内容。

## 遇到问题

| 现象 | 处理方法 |
| --- | --- |
| 终端找不到 npm | 重新打开终端，运行 `node -v` 和 `npm -v`。确认 Node.js 为 24 或更高版本 |
| PowerShell 提示不能运行 npm.ps1 | 在项目文件夹运行 `.\setup.cmd` 和 `.\run.cmd` |
| macOS 或 Linux 解压后缺少执行权限 | 在项目文件夹打开终端，依次运行 `sh ./setup` 和 `sh ./run` |
| 浏览器没有自动打开 | 手动打开启动窗口显示的本机地址 |
| 端口 4380 被占用 | 桌面启动器会自动换端口。终端可运行 `./run --port 0`，Windows 用 `.\run.cmd --port 0` |
| 依赖下载中断或版本不匹配 | 恢复网络后运行 `npm ci --omit=dev`，再运行 `npm start`。这会重建项目依赖 |
| 视频工具下载失败 | 可先看示例。网络恢复后运行 `npm run setup` 重试，再重启游感。也可[手动指定路径](docs/guide.md#视频工具) |
| OMP 没有列出模型 | 运行 `omp --version` 和 `omp setup`，再点「重新检查」。也可[手动配置模型](docs/guide.md#连接模型) |

## 更多用法

[使用手册](docs/guide.md) · [配置各档模型](docs/guide.md#评测模型) · [分享问题页](docs/guide.md#分享问题页) · [制作活动视频](docs/guide.md#活动视频) · [语音识别](docs/guide.md#可选能力) · [测试台与盲评](docs/guide.md#用终稿盲评选择模型和流程)

日常评测无需安装测试台。开发者首次使用测试台时，先运行 `npm ci --include=dev`，再运行 `npm run dev`。详见[开发与验证](docs/guide.md#验证安装和开发)。

[GitHub Actions](https://github.com/bakabird/playfeel/actions/workflows/platform-smoke.yml) 展示 Windows、Linux（Ubuntu）和 macOS 的最新测试结果。测试覆盖首次启动、初始化向导和启动器，使用真实 FFmpeg 处理有声录像，使用模拟模型验证速评、双审和归档。

## 许可证

游感采用 [MIT + NO CLAUDE 许可证（MITNC-1.0）](LICENSE)。第 2 条列明了授权范围之外的主体，包括 Anthropic 及其关联方。
